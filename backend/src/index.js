import { clean, DAY, norm } from '../../shared.js';
import { log, outbox, Problem, query, read, rows, save, withLease } from './db.js';
import { addWatch, checkWatches, playlistId, spotifyPlaylists, syncPlaylist } from './playlists.js';
import { deliverPush, subscription } from './push.js';
import { conversation, enqueue, runQueue, trackUri, unpack } from './queue.js';
import { connect, ORIGIN, slim, spotify, token } from './spotify.js';

const CORS = {
  'Access-Control-Allow-Origin': ORIGIN,
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization,Content-Type',
  'Access-Control-Max-Age': '600',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
const json = (data, status = 200) => Response.json(data, { status, headers: CORS });
const encoder = new TextEncoder();
const safeSettings = s => ({ ...s, testMode: s.testMode !== false });

async function hash(key) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(key)));
  return digest.toHex();
}

async function authorized(key, expected) {
  return /^[A-Za-z0-9_-]{43}$/.test(key) && /^[0-9a-f]{64}$/.test(expected || '') &&
    crypto.subtle.timingSafeEqual(encoder.encode(await hash(key)), encoder.encode(expected));
}

async function input(request) {
  const limit = 1_000_000;
  if (Number(request.headers.get('Content-Length')) > limit) throw new Problem('Request is too large', 413);
  const reader = request.body?.getReader();
  if (!reader) throw new Problem('Request body is required');
  const decoder = new TextDecoder();
  let text = '', size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Problem('Request is too large', 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  try {
    const value = JSON.parse(text + decoder.decode());
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw new Problem('Expected a JSON object');
}

async function state(env) {
  const db = env.DB;
  const result = await db.batch([
    db.prepare("SELECT k,v FROM kv WHERE k IN ('settings','me','tokens','playlists','lastCron','migrated')"),
    db.prepare('SELECT * FROM watch ORDER BY name'),
    db.prepare('SELECT phrase,json FROM learn ORDER BY phrase'),
    db.prepare(`SELECT * FROM queue WHERE status IN ('pending','running','verifying')
      UNION ALL SELECT * FROM (SELECT * FROM queue WHERE status IN ('done','failed','cancelled') ORDER BY updated DESC LIMIT 30)`),
    db.prepare('SELECT 1 FROM push_subs LIMIT 1'),
  ]);
  const values = Object.fromEntries(result[0].results.map(r => [r.k, JSON.parse(r.v)]));
  const settings = safeSettings(values.settings);
  const tokens = values.tokens;
  return {
    settings, me: values.me ?? null, playlists: values.playlists ?? [], connected: !!tokens && !tokens.disconnected,
    spotifyExpiry: tokens?.reauthorizeAt ?? null, accessExpiry: tokens?.expires ?? null,
    lastCron: values.lastCron ?? null, migrated: !!values.migrated, pushEnabled: !!result[4].results.length,
    vapidPublicKey: env.VAPID_PUBLIC_KEY || null,
    watch: result[1].results.map(({ changed_at, next_check, ...w }) => ({ ...w, changedAt: changed_at })),
    learn: Object.fromEntries(result[2].results.map(r => [r.phrase, JSON.parse(r.json)])),
    queue: result[3].results.map(unpack),
    ...await conversation(db, settings.pid || '', settings, values.me),
  };
}

function applySettings(current, data) {
  const next = safeSettings(current);
  if ('pid' in data) {
    if (!playlistId(data.pid)) throw new Problem('Invalid shared playlist');
    next.pid = data.pid;
  }
  if ('friendName' in data) next.friendName = String(data.friendName || '').trim().slice(0, 80);
  if ('standDownSec' in data) {
    if (![0, 10, 30, 60, 300, 900, 3600].includes(data.standDownSec)) throw new Problem('Invalid stand-down');
    next.standDownSec = data.standDownSec;
  }
  for (const key of ['swaps', 'rephrase']) {
    if (data[key] === null) delete next[key];
    else if (typeof data[key] === 'string' && data[key].length < 32_000) next[key] = data[key];
  }
  if (data.testMode === true) next.testMode = true;
  if (data.testMode === false) throw new Problem('Sign in to Spotify to enable live mode');
  return next;
}

const usableLearn = (phrase, t, kind) => trackUri(t?.uri) && typeof t.name === 'string' && !!phrase &&
  (clean(t.name) === phrase || (['swap','reword'].includes(kind) && !(' ' + clean(t.name) + ' ').includes(' ' + phrase + ' ')));

async function migrate(db, data) {
  if (await read(db, 'migrated')) return;
  const settings = applySettings(await read(db, 'settings'), data.settings || {});
  const batch = [
    save(db, 'settings', settings),
    save(db, 'migrated', true),
    log(db, 'Imported local app settings and message history.'),
  ];
  for (const [phrase, t] of Object.entries(data.learn || {})) {
    if (usableLearn(norm(phrase), t, 'reword')) batch.push(query(db, 'INSERT OR IGNORE INTO learn VALUES (?,?)', norm(phrase), JSON.stringify(t)));
  }
  for (const [pid, legacy] of Object.entries(data.playlists || {})) {
    if (!playlistId(pid)) continue;
    for (const [kind, keys] of [['msg', legacy.msgKeys], ['song', legacy.songKeys]]) {
      if (!Array.isArray(keys)) continue;
      batch.push(query(db, 'INSERT OR REPLACE INTO msg_keys SELECT ?,value,? FROM json_each(?) WHERE type=\'text\'',
        pid, kind, JSON.stringify(keys)));
    }
    for (const rec of legacy.archive || []) {
      if (!Array.isArray(rec.tracks)) continue;
      const isTest = rec.test && String(rec.key).startsWith('test|');
      batch.push(query(db, 'INSERT OR IGNORE INTO archive VALUES (?,?,?,?)',
        crypto.randomUUID(), pid, JSON.stringify({ ...rec, isTest, tkeys: rec.tracks.map(t => t.uri + '|' + t.at) }), +!!rec.test));
    }
    for (const t of legacy.testSent || []) {
      if (!Number.isFinite(t.at) || !Array.isArray(t.tracks)) continue;
      batch.push(query(db, 'INSERT OR IGNORE INTO test_sent VALUES (?,?,?,?)',
        'test|' + pid + '|' + t.at, pid, t.at, JSON.stringify({ tracks: t.tracks })));
    }
  }
  for (const op of Array.isArray(data.pending) ? data.pending : []) {
    if (!playlistId(op.pid) || !['add','del'].includes(op.type)) continue;
    const now = Date.now();
    batch.push(query(db, `INSERT INTO queue (id,type,pid,due,json,status,test,check_result,created,updated)
      VALUES (?,?,?,?,?,'cancelled',1,?,?,?)`, crypto.randomUUID(), op.type, op.pid, now,
      JSON.stringify({ legacy: true, label: String(op.label || 'Previously queued action').slice(0, 120) }),
      'Imported from the old phone queue. Queue again if you still want it.', now, now));
  }
  for (const w of data.watch || []) {
    if (!playlistId(w.id)) continue;
    batch.push(query(db, `INSERT OR IGNORE INTO watch (id,name,owner,snap,total,fresh,changed_at)
      VALUES (?,?,?,?,?,?,?)`, w.id, w.name || 'Playlist', w.owner || '', w.snap || '', w.total ?? null, w.fresh || '', w.changedAt || 0));
  }
  await db.batch(batch);
}

async function search(env, data) {
  const phrase = String(data.phrase || '').trim();
  const offset = Number(data.offset || 0);
  if (!phrase || phrase.length > 256 || ![0, 10, 20, 30, 40].includes(offset)) {
    throw new Problem('Invalid search');
  }
  const key = JSON.stringify([phrase, offset]);
  const cached = await query(env.DB, 'SELECT json FROM search_cache WHERE k=? AND t>?', key, Date.now() - 14 * DAY).first('json');
  if (cached) return JSON.parse(cached);
  const api = spotify(env);
  const p = new URLSearchParams({ q: phrase, type: 'track', limit: '10', offset: String(offset) });
  const result = await api('/search?' + p);
  const tracks = (result.tracks?.items || []).filter(t => trackUri(t?.uri)).map(slim);
  await query(env.DB, 'INSERT OR REPLACE INTO search_cache VALUES (?,?,?)', key, JSON.stringify(tracks), Date.now()).run();
  return tracks;
}

async function maintenance(env, cron = false) {
  const db = env.DB;
  try {
    await withLease(db, 'work', async assertLease => {
      const settings = await read(db, 'settings');
      const me = await read(db, 'me');
      const api = spotify(env);
      let problem = '';
      const step = async work => {
        try { await work(); }
        catch (err) { problem ||= err instanceof Problem ? err.message : 'Background processing failed'; }
      };
      await step(() => runQueue(db, api, settings, me, assertLease));
      const t = await read(db, 'tokens');
      if (t && !t.disconnected && me) {
        await step(async () => {
          if (settings.pid) await syncPlaylist(db, api, settings, me, assertLease);
          else await token(env);
        });
        if (!problem || !/slow down|out of time/.test(problem)) await step(() => checkWatches(db, api));
      }
      await step(() => deliverPush(db, env));
      const last = await read(db, 'lastProblem');
      await db.batch([
        ...(cron ? [save(db, 'lastCron', { at: Date.now(), problem })] : []),
        ...(problem !== (last || '') ? [
          save(db, 'lastProblem', problem),
          ...(problem ? [log(db, problem, 'warn')] : []),
        ] : []),
      ]);
      if (cron && new Date().getUTCMinutes() === 0) {
        await db.batch([
          db.prepare('DELETE FROM log WHERE id < (SELECT id FROM log ORDER BY id DESC LIMIT 1 OFFSET 499)'),
          query(db, 'DELETE FROM search_cache WHERE t<?', Date.now() - 14 * DAY),
          db.prepare('DELETE FROM search_cache WHERE k IN (SELECT k FROM search_cache ORDER BY t DESC LIMIT -1 OFFSET 1200)'),
        ]);
      }
    });
  } catch (e) {
    if (e.status !== 409) throw e;
  }
}

async function route(env, request, ctx) {
  const { pathname } = new URL(request.url);
  const method = request.method;
  const origin = request.headers.get('Origin');
  if (origin && origin !== ORIGIN) throw new Problem('Origin forbidden', 403);
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const db = env.DB;
  const key = (request.headers.get('Authorization') || '').match(/^Bearer ([\w-]{43})$/)?.[1] || '';
  if (pathname === '/api/setup' && method === 'POST') {
    if (!await authorized(key, env.SETUP_KEY_HASH)) throw new Problem('Setup authorization required', 401);
    const secret = crypto.getRandomValues(new Uint8Array(32)).toBase64({ alphabet: 'base64url', omitPadding: true });
    const row = await query(db, `INSERT INTO kv (k,v) VALUES ('appKeyHash',?) ON CONFLICT(k) DO NOTHING RETURNING k`,
      JSON.stringify(await hash(secret))).first();
    if (!row) throw new Problem('This Worker is already set up', 409);
    return json({ appKey: secret }, 201);
  }
  if (!await authorized(key, env.APP_KEY_HASH || await read(db, 'appKeyHash'))) {
    throw new Problem('Invalid app key', 401);
  }
  const kick = () => ctx.waitUntil(maintenance(env));
  if (method === 'GET' && pathname === '/api/state') return json(await state(env));
  if (method === 'GET' && pathname === '/api/log') {
    return json(await rows(db, 'SELECT t,level,msg FROM log ORDER BY id DESC LIMIT 50'));
  }
  if (method === 'POST' && pathname === '/api/check') { kick(); return json({}, 202); }
  if (method === 'POST' && pathname === '/api/spotify/connect') {
    const data = await input(request);
    await withLease(db, 'work', () => connect(env, data));
    kick();
    return json({});
  }
  if (method === 'POST' && pathname === '/api/migrate') {
    const data = await input(request);
    await withLease(db, 'work', () => migrate(db, data));
    kick();
    return json({});
  }
  if (method === 'GET' && pathname === '/api/playlists') {
    const me = await read(db, 'me');
    const list = (await spotifyPlaylists(spotify(env))).filter(p => p.owner === me?.id || p.collaborative);
    await save(db, 'playlists', list).run();
    return json(list);
  }
  if (method === 'POST' && pathname === '/api/settings') {
    const data = await input(request);
    await withLease(db, 'work', async () => {
      const settings = applySettings(await read(db, 'settings'), data);
      await db.batch([
        save(db, 'settings', settings),
        ...(data.testMode === true ? [
          query(db, "UPDATE queue SET status='cancelled',updated=? WHERE test=0 AND status='pending'", Date.now()),
          log(db, 'Test mode enabled. Spotify writes blocked.'),
        ] : []),
      ]);
    });
    if (data.pid) kick();
    return json({});
  }
  if (method === 'POST' && pathname === '/api/queue') {
    const data = await input(request);
    const op = await withLease(db, 'work', async () => enqueue(db, await read(db, 'settings'), await read(db, 'me'), data));
    if (op.due <= Date.now()) kick();
    return json(op, 201);
  }
  const action = pathname.match(/^\/api\/queue\/([\w-]+)\/(cancel|now)$/);
  if (method === 'POST' && action) {
    const [_, id, kind] = action;
    const now = Date.now();
    const row = await query(db, kind === 'cancel'
      ? "UPDATE queue SET status='cancelled',updated=? WHERE id=? AND status='pending' RETURNING id"
      : "UPDATE queue SET due=?,updated=? WHERE id=? AND status='pending' RETURNING id",
    ...(kind === 'cancel' ? [now,id] : [now,now,id])).first();
    if (!row) throw new Problem('This action has already started or finished', 409);
    if (kind === 'now') kick();
    return json({});
  }
  const msg = pathname.match(/^\/api\/messages\/(.+)\/song$/);
  if (method === 'POST' && msg) {
    const settings = await read(db, 'settings');
    const conv = await conversation(db, settings.pid || '', settings, await read(db, 'me'));
    const target = conv.messages.find(m => m.key === decodeURIComponent(msg[1]) && !m.test && !m.deleted);
    if (!target) throw new Problem('Message not found', 404);
    await query(db, `UPDATE msg_keys SET kind='song' WHERE pid=? AND key IN (SELECT value FROM json_each(?))`,
      settings.pid, JSON.stringify(target.tracks.map(t => t.key))).run();
    return json({});
  }
  if (method === 'POST' && pathname === '/api/messages/seen') {
    const data = await input(request);
    if (!playlistId(data.pid) || !Number.isFinite(data.at) || data.at > Date.now()) throw new Problem('Invalid read marker');
    await query(db, 'UPDATE playlists SET seen=max(seen,?) WHERE pid=?', data.at, data.pid).run();
    return json({});
  }
  if (method === 'DELETE' && pathname === '/api/test') {
    await withLease(db, 'work', async () => {
      const { pid } = await read(db, 'settings');
      await db.batch([
        query(db, 'DELETE FROM test_sent WHERE pid=?', pid || ''),
        query(db, 'DELETE FROM archive WHERE pid=? AND test=1', pid || ''),
        query(db, "UPDATE queue SET status='cancelled',updated=? WHERE pid=? AND test=1 AND status IN ('pending','running')", Date.now(), pid || ''),
      ]);
    });
    return json({});
  }
  if (method === 'POST' && pathname === '/api/search') return json(await search(env, await input(request)));
  if (method === 'POST' && pathname === '/api/learn') {
    const { phrase, track, kind } = await input(request);
    const k = norm(phrase);
    if (kind === 'extra' || !usableLearn(k, track, kind)) return json({});
    const t = { id: track.id, uri: track.uri, name: track.name, artist: track.artist, img: track.img, album: track.album, ms: track.ms, explicit: track.explicit };
    await query(db, `INSERT INTO learn VALUES (?,?) ON CONFLICT(phrase) DO UPDATE SET json=json_set(excluded.json,'$.n',
      CASE WHEN learn.json->>'uri'=excluded.json->>'uri' THEN coalesce(learn.json->>'n',0)+1 ELSE 1 END)`,
      k, JSON.stringify({ ...t, n: 1, at: Date.now() })).run();
    return json({});
  }
  if (method === 'DELETE' && pathname === '/api/learn') {
    await db.batch([db.prepare('DELETE FROM learn'), db.prepare('DELETE FROM search_cache')]);
    return json({});
  }
  if (method === 'DELETE' && pathname.startsWith('/api/learn/')) {
    await query(db, 'DELETE FROM learn WHERE phrase=?', norm(decodeURIComponent(pathname.slice(11)))).run();
    return json({});
  }
  if (method === 'POST' && pathname === '/api/watch') {
    const data = await input(request);
    await addWatch(db, spotify(env), data.link);
    return json({});
  }
  const watch = pathname.match(/^\/api\/watch\/([A-Za-z0-9]{22})(\/seen)?$/);
  if (watch && method === 'DELETE' && !watch[2]) {
    await query(db, 'DELETE FROM watch WHERE id=?', watch[1]).run();
    return json({});
  }
  if (watch && method === 'POST' && watch[2]) {
    await query(db, "UPDATE watch SET fresh='' WHERE id=?", watch[1]).run();
    return json({});
  }
  if (pathname === '/api/push/subscribe' && method === 'POST') {
    const sub = subscription((await input(request)).subscription);
    if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY || !env.VAPID_SUBJECT) throw new Problem('Push keys are missing', 503);
    await db.batch([
      query(db, 'DELETE FROM push_subs WHERE endpoint<>?', sub.endpoint),
      query(db, 'INSERT OR REPLACE INTO push_subs VALUES (?,?,?)', sub.endpoint, JSON.stringify(sub), Date.now()),
    ]);
    return json({});
  }
  if (pathname === '/api/push/test' && method === 'POST') {
    await outbox(db, crypto.randomUUID(), { title: 'Mixtape Messages', body: 'Background alerts are connected.', route: { view: 'settings' } }).run();
    kick();
    return json({}, 202);
  }
  throw new Problem('Endpoint not found', 404);
}

export default {
  async fetch(request, env, ctx) {
    try { return await route(env, request, ctx); }
    catch (e) {
      if (e instanceof Problem) return json({ error: e.message }, e.status === 204 ? 502 : e.status);
      if (e instanceof URIError) return json({ error: 'Invalid request path' }, 400);
      console.error('Mixtape API processing failed');
      return json({ error: 'The Worker could not complete the request' }, 500);
    }
  },
  scheduled(_controller, env, ctx) {
    ctx.waitUntil(maintenance(env, true));
  },
};
