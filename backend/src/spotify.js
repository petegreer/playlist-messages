import { DAY, WRITE_SCOPES } from '../../shared.js';
import { log, outbox, Problem, read, save, withLease } from './db.js';

export const ORIGIN = 'https://petegreer.github.io';
export const REDIRECT = ORIGIN + '/playlist-messages/';
const API = 'https://api.spotify.com/v1';
const TOKEN = 'https://accounts.spotify.com/api/token';

async function request(env, url, options = {}) {
  let response;
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(8_000) });
  } catch {
    throw new Problem('Spotify did not respond', 503);
  }
  if (response.status === 429) {
    const seconds = Number(response.headers.get('Retry-After')) || 2;
    await save(env.DB, 'spotifyRetryAt', Date.now() + seconds * 1000).run();
    await response.body?.cancel();
    throw new Problem('Spotify asked us to slow down. Try again shortly.', 429);
  }
  return response;
}

async function rateLimit(db) {
  if (await read(db, 'spotifyRetryAt', 0) > Date.now()) {
    throw new Problem('Spotify asked us to slow down. Try again shortly.', 429);
  }
}

async function exchange(env, fields, previous) {
  await rateLimit(env.DB);
  const response = await request(env, TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: env.SPOTIFY_CLIENT_ID, ...fields }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.access_token || !(data.refresh_token || previous?.refresh)) {
    if (previous && ['invalid_grant', 'invalid_token'].includes(data.error)) {
      const id = crypto.randomUUID();
      await env.DB.batch([
        save(env.DB, 'tokens', { ...previous, disconnected: true }),
        log(env.DB, 'Spotify session expired. Sign in again.', 'warn'),
        outbox(env.DB, id, { title: 'Sign in again', body: 'Reconnect Spotify in Mixtape Messages.', route: { view: 'settings' }, tag: 'spotify-sign-in' }),
      ]);
      throw new Problem('Spotify session expired. Sign in again.', 401);
    }
    throw new Problem(previous ? 'Spotify token refresh failed' : 'Spotify sign-in failed. Try again.', response.status >= 500 ? 503 : 400);
  }
  return {
    access: data.access_token,
    refresh: data.refresh_token || previous.refresh,
    expires: Date.now() + data.expires_in * 1000,
    scope: data.scope ?? previous?.scope ?? '',
    reauthorizeAt: previous?.reauthorizeAt ?? Date.now() + 180 * DAY,
  };
}

export async function token(env, forceAccess) {
  const db = env.DB;
  const usable = t => t && (forceAccess ? t.access !== forceAccess : t.expires > Date.now() + 60_000);
  const initial = await read(db, 'tokens');
  if (!initial || initial.disconnected) throw new Problem('Sign in to Spotify', 401);
  if (usable(initial)) return initial;
  return withLease(db, 'spotify-token', async () => {
    const current = await read(db, 'tokens');
    if (!current || current.disconnected) throw new Problem('Sign in to Spotify', 401);
    if (usable(current)) return current;
    const updated = await exchange(env, { grant_type: 'refresh_token', refresh_token: current.refresh }, current);
    await save(db, 'tokens', updated).run();
    return updated;
  });
}

export function writable(t) {
  const scopes = new Set(t?.scope?.split(' '));
  return WRITE_SCOPES.split(' ').filter(s => s.startsWith('playlist-modify')).every(s => scopes.has(s));
}

async function call(env, path, t, method, body) {
  const url = new URL(path.startsWith('/') ? API + path : path);
  if (url.origin !== 'https://api.spotify.com' || !url.pathname.startsWith('/v1/')) {
    throw new Problem('Invalid Spotify API path', 502);
  }
  return request(env, url, {
    method,
    headers: { Authorization: 'Bearer ' + t.access, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
}

async function result(response) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Problem('Spotify returned HTTP ' + response.status, response.status);
  }
  return response.status === 204 ? {} : response.json();
}

export async function connect(env, input) {
  if (input.redirect_uri !== REDIRECT || typeof input.code !== 'string' ||
      !/^[A-Za-z0-9._~-]{43,128}$/.test(input.code_verifier || '')) {
    throw new Problem('Invalid Spotify sign-in');
  }
  return withLease(env.DB, 'spotify-token', async () => {
    const db = env.DB;
    const t = await exchange(env, {
      grant_type: 'authorization_code', code: input.code,
      code_verifier: input.code_verifier, redirect_uri: REDIRECT,
    });
    const me = await result(await call(env, '/me', t, 'GET'));
    if (!me.id) throw new Problem('Spotify returned no account ID', 502);
    const owner = await read(db, 'me');
    if (owner && me.id !== owner.id) throw new Problem('Sign in with your original Spotify account', 403);
    const settings = await read(db, 'settings');
    const live = input.live === true && writable(t);
    if (input.live === true && !live) throw new Problem('Spotify did not grant playlist write permissions', 403);
    if (!live && /playlist-modify/.test(t.scope)) throw new Problem('Spotify granted write permissions during read-only sign-in', 403);
    await db.batch([
      save(db, 'me', { id: me.id, display_name: me.display_name }),
      save(db, 'tokens', t),
      save(db, 'settings', { ...settings, testMode: !live }),
      ...(!live ? [db.prepare("UPDATE queue SET status='cancelled', updated=? WHERE test=0 AND status='pending'").bind(Date.now())] : []),
      log(db, live ? 'Spotify connected with live playlist access.' : 'Spotify connected in test mode with read-only access.'),
    ]);
  });
}

export function spotify(env) {
  let t, requests = 0, blocked = false;
  const api = async (path, { method = 'GET', body, assertLease } = {}) => {
    if (++requests > 40) throw new Problem('Spotify check reached its request budget', 503);
    if (blocked) throw new Problem('Spotify asked us to slow down. Try again shortly.', 429);
    if (!t) {
      await rateLimit(env.DB);
      t = await token(env);
    }
    if (method !== 'GET') {
      await assertLease();
      const settings = await read(env.DB, 'settings');
      if (settings.testMode !== false || !writable(t)) {
        await log(env.DB, 'Blocked Spotify write while test mode is on or write scope is missing.', 'warn').run();
        throw new Problem('Spotify writes are disabled', 403);
      }
      await log(env.DB, 'Spotify playlist write: ' + method).run();
    }
    const fetchSpotify = async () => {
      try { return await call(env, path, t, method, body); }
      catch (e) {
        if (e.status === 429) blocked = true;
        throw e;
      }
    };
    let response = await fetchSpotify();
    if (response.status === 401 && method === 'GET') {
      await response.body?.cancel();
      t = await token(env, t.access);
      response = await fetchSpotify();
    }
    return result(response);
  };
  api.remaining = () => 40 - requests;
  return api;
}

export const fallbackStatus = e => [400, 403, 404].includes(e.status);
export const slim = t => ({
  id: t.id, uri: t.linked_from?.uri || t.uri, name: t.name,
  artist: (t.artists || []).map(a => a.name).join(', '),
  img: t.album?.images?.at(-1)?.url || '', album: t.album?.name || '',
  ms: t.duration_ms || 0, explicit: !!t.explicit,
});
