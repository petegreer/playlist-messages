import { clean, DAY, DROPPABLE, hasQuestionMark, MAX_PHRASE_WORDS, MAX_SAVED_SEARCH_KEYS, norm, trackUri } from '../../shared.js';
import { Problem, query, rows } from './db.js';
import { slim, spotify } from './spotify.js';

const SEARCH_GAP_MS = 5_000;
const MISS_TTL = 7 * DAY;
const HIT_TTL = 30 * DAY;
const MAX_DISCOVERED_ARTISTS = 2;
const titleContains = (title, phrase) => (' ' + clean(title) + ' ').includes(' ' + phrase + ' ');
const artistMatches = (track, artist) => [track.artist, ...track.artist.split(', ')]
  .some(name => norm(name) === norm(artist));

function artistHints(names, preferred) {
  const artists = new Map();
  for (const name of names.slice(0, 8)) {
    if (typeof name !== 'string') continue;
    const artist = name.replaceAll('"', '').trim();
    const key = norm(artist);
    if (!key || key === norm(preferred) || artist.length > 100 || artists.has(key)) continue;
    artists.set(key, artist);
    if (artists.size === MAX_DISCOVERED_ARTISTS) break;
  }
  return artists.values();
}

async function searchTracks(db, api, phrase, offset = 0) {
  const key = JSON.stringify([phrase, offset]);
  const cached = await query(db, 'SELECT json FROM search_cache WHERE k=? AND t>?', key, Date.now() - MISS_TTL).first('json');
  if (cached !== null) return { tracks: JSON.parse(cached), searched: false };

  const now = Date.now();
  const slot = await query(db, `INSERT INTO spotify_search_requests (at)
    SELECT ? WHERE NOT EXISTS (SELECT 1 FROM spotify_search_requests WHERE at>?) RETURNING id`,
    now, now - SEARCH_GAP_MS).first();
  if (!slot) {
    const latest = await query(db, 'SELECT max(at) AS at FROM spotify_search_requests').first('at');
    const error = new Problem('Waiting before the next Spotify search.', 429);
    error.searchWaitMs = Math.max(100, latest + SEARCH_GAP_MS - Date.now());
    throw error;
  }

  const p = new URLSearchParams({ q: phrase, type: 'track', limit: '10', offset: String(offset) });
  const result = await api('/search?' + p);
  if (!Array.isArray(result.tracks?.items)) throw new Problem('Spotify did not return search results', 502);
  const tracks = result.tracks.items.filter(t => trackUri(t?.uri)).map(slim);
  await query(db, 'INSERT OR REPLACE INTO search_cache VALUES (?,?,?)', key, JSON.stringify(tracks), now).run();
  return { tracks, searched: true };
}

export async function manualSearch(env, data) {
  const phrase = String(data.phrase || '').trim();
  const offset = Number(data.offset || 0);
  if (!phrase || phrase.length > 256 || ![0, 10, 20, 30, 40].includes(offset)) throw new Problem('Invalid search');
  return (await searchTracks(env.DB, spotify(env), phrase, offset)).tracks;
}

export async function savedPhrases(db, { phrases }) {
  if (!Array.isArray(phrases) || phrases.length > MAX_SAVED_SEARCH_KEYS ||
      phrases.some(phrase => typeof phrase !== 'string' || phrase.length > 256)) {
    throw new Problem('Invalid saved search request');
  }
  const keys = [...new Set(phrases.map(norm).filter(key => key && key.split(' ').length <= MAX_PHRASE_WORDS))];
  if (!keys.length) return {};
  const cached = await rows(db, `SELECT phrase,result,expires FROM phrase_results WHERE expires>? AND
    phrase IN (SELECT value FROM json_each(?)) ORDER BY phrase LIKE 'plain:%'`, Date.now(),
    JSON.stringify(keys.flatMap(key => [key, 'plain:' + key])));
  const results = new Map();
  for (const { phrase, result, expires } of cached) {
    const data = JSON.parse(result);
    if (!phrase.startsWith('plain:')) {
      results.set(phrase, { ...data, expiresAt: expires });
    } else if (data.exact.length) {
      const key = phrase.slice(6), previous = results.get(key);
      const exact = [...new Map([...(previous?.exact || []), ...data.exact].map(track => [track.uri, track])).values()]
        .sort((a, b) => Number(hasQuestionMark(a.name)) - Number(hasQuestionMark(b.name)));
      results.set(key, { ...data, exact, expiresAt: Math.min(expires, previous?.expiresAt ?? expires) });
    }
  }
  return Object.fromEntries(results);
}

export async function lookupPhrase(env, data) {
  const phrase = String(data.phrase || '').trim().replace(/"/g, '');
  const key = norm(phrase);
  const wordCount = key.split(' ').length;
  if (!key || phrase.length > 256 || wordCount > MAX_PHRASE_WORDS) throw new Problem('Invalid phrase');
  const plainTitle = data.plainTitle === true;
  const cacheKey = plainTitle ? 'plain:' + key : key;
  const matches = track => clean(track.name) === key && (!plainTitle || !hasQuestionMark(track.name));
  const discover = data.discover === true && wordCount <= 2;
  const hints = discover && Array.isArray(data.artistHints) ? data.artistHints : null;
  const maxQueries = Number.isInteger(data.maxQueries) ? Math.max(0, Math.min(6, data.maxQueries)) : null;
  const cacheOnly = data.cacheOnly === true || maxQueries === 0;
  const artist = String(data.artist || '').trim().replace(/"/g, '').slice(0, 100);
  const canRequestArtists = discover && (maxQueries === null || !artist);

  const { DB: db } = env;
  if (plainTitle) {
    const ordinary = await query(db, 'SELECT result,expires FROM phrase_results WHERE phrase=? AND expires>?',
      key, Date.now()).first();
    if (ordinary) {
      const result = JSON.parse(ordinary.result);
      const exact = result.exact.filter(matches);
      if (exact.length) return { ...result, exact, expiresAt: ordinary.expires, searched: false, queriesChecked: 0, needArtists: false };
    }
  }
  const row = await query(db, 'SELECT result,expires FROM phrase_results WHERE phrase=? AND expires>?',
    cacheKey, Date.now()).first();
  const previous = row && JSON.parse(row.result);
  if (previous) {
    const needArtists = canRequestArtists && !previous.exact.length && !previous.discoveryChecked && !cacheOnly;
    if (!needArtists || hints === null) {
      return { ...previous, expiresAt: row.expires, searched: false, queriesChecked: 0, needArtists };
    }
  }
  if (cacheOnly) return null;
  if (maxQueries !== null && canRequestArtists && hints === null) {
    return { exact: [], suggestions: [], expiresAt: Date.now(), searched: false, queriesChecked: 0, needArtists: true };
  }

  const titleQuery = `track:"${phrase}"`;
  const byTitle = { text: titleQuery };
  const byArtist = name => ({ text: titleQuery + ` artist:"${name}"`, name });
  const targets = [...artistHints(hints || [], artist)].map(byArtist);
  const direct = artist ? [byArtist(artist), byTitle] : wordCount <= 2 ? [byTitle, { text: phrase }] : [byTitle];
  const queries = maxQueries === null ? [...(previous ? [] : direct), ...targets]
    : [...(artist ? [byArtist(artist)] : []), ...targets, byTitle];
  const api = spotify(env);
  const candidates = new Map((previous?.suggestions || []).map(track => [track.uri, track]));
  let exact = [], searched = false, queriesChecked = 0;

  for (const { text, name } of queries.slice(0, maxQueries ?? queries.length)) {
    const result = await searchTracks(db, api, text);
    queriesChecked++;
    searched ||= result.searched;
    for (const t of result.tracks) if (!candidates.has(t.uri)) candidates.set(t.uri, t);
    exact = result.tracks.filter(t => matches(t) && (!name || artistMatches(t, name)));
    if (exact.length) break;
  }
  if (!exact.length) exact = [...candidates.values()].filter(matches);

  const searchIncomplete = !exact.length && queriesChecked < queries.length;
  const discoveryChecked = hints !== null && data.catalogUnavailable !== true && !searchIncomplete;
  const saved = {
    exact: [...new Map(exact.map(t => [t.uri, t])).values()],
    suggestions: [...candidates.values()].filter(t => !matches(t) && titleContains(t.name, key))
      .sort((a, b) => clean(a.name).length - clean(b.name).length).slice(0, 6),
    discoveryChecked,
  };
  const now = Date.now();
  if (searchIncomplete) return { ...saved, expiresAt: now, searched, queriesChecked, searchIncomplete };
  const expiresAt = now + (exact.length ? HIT_TTL : MISS_TTL);
  await query(db, `INSERT INTO phrase_results VALUES (?,?,?,?) ON CONFLICT(phrase) DO UPDATE SET
    result=excluded.result,missed=excluded.missed,expires=excluded.expires
    WHERE phrase_results.expires<=? OR excluded.missed=0 OR
      (phrase_results.missed=1 AND NOT coalesce(json_extract(phrase_results.result,'$.discoveryChecked'),0))`,
    cacheKey, JSON.stringify(saved), +!exact.length, expiresAt, now).run();
  return { ...saved, expiresAt, searched, queriesChecked, needArtists: canRequestArtists && !exact.length && hints === null };
}

export const usableLearn = (phrase, track, kind) => trackUri(track?.uri) && typeof track.name === 'string' &&
  !!phrase && (clean(track.name) === phrase ||
    (['swap', 'reword'].includes(kind) && !titleContains(track.name, phrase)));

export function rememberPick(db, key, track) {
  const { id, uri, name, artist, img, album, ms, explicit } = track;
  return query(db, `INSERT INTO learn VALUES (?,?) ON CONFLICT(phrase) DO UPDATE SET json=json_set(excluded.json,'$.n',
    CASE WHEN learn.json->>'uri'=excluded.json->>'uri' THEN coalesce(learn.json->>'n',0)+1 ELSE 1 END)`,
    key, JSON.stringify({ id, uri, name, artist, img, album, ms, explicit, n: 1, at: Date.now() }));
}

export async function rememberReading(db, reading, tracks) {
  if (!Array.isArray(reading) || !reading.length || reading.length > 800) return [];
  let nextTrack = 0;
  const parts = reading.map(entry => {
    const phrase = norm(entry?.phrase);
    const dropped = entry?.kind === 'dropped';
    const track = dropped ? null : tracks[nextTrack++];
    const usable = phrase && phrase.length <= 256 && (dropped
      ? phrase.split(' ').every(word => DROPPABLE.has(word))
      : ['exact', 'swap', 'reword'].includes(entry?.kind) && usableLearn(phrase, track, entry.kind));
    return { phrase, dropped, track, usable };
  });
  if (nextTrack !== tracks.length) return [];

  const updates = parts.filter(p => p.usable && !p.dropped).map(p => rememberPick(db, p.phrase, p.track));
  const possibleSplits = new Map();
  for (let start = 0; start < parts.length - 1; start++) {
    let compound = '', songCount = 0;
    for (let end = start; end < parts.length; end++) {
      const part = parts[end];
      if (!part.usable) break;
      compound = compound ? compound + ' ' + part.phrase : part.phrase;
      if (compound.length > 256 || compound.split(' ').length > MAX_PHRASE_WORDS) break;
      if (!part.dropped) songCount++;
      if (songCount >= 2) {
        possibleSplits.set(compound, parts.slice(start, end + 1).map(({ phrase, dropped }) => ({ phrase, dropped })));
      }
    }
  }
  if (possibleSplits.size) {
    const missed = await rows(db, `SELECT phrase FROM phrase_results WHERE missed=1
      AND phrase IN (SELECT value FROM json_each(?))`, JSON.stringify([...possibleSplits.keys()]));
    updates.push(...missed.map(({ phrase }) => query(db, 'INSERT OR REPLACE INTO phrase_splits VALUES (?,?)',
      phrase, JSON.stringify(possibleSplits.get(phrase)))));
  }
  return updates;
}
