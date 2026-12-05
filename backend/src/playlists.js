import { DAY, group, keyOf } from '../../shared.js';
import { log, outbox, Problem, query, rows } from './db.js';
import { fallbackStatus, slim } from './spotify.js';

export const playlistId = s => /^[A-Za-z0-9]{22}$/.test(s || '');
export const nextCheckAt = (minutes, checkedAt = Date.now()) => Math.floor(checkedAt / 60_000) * 60_000 + minutes * 60_000;
export function parsePlaylist(value) {
  const text = String(value || '').trim();
  if (playlistId(text)) return text;
  return text.match(/^(?:https:\/\/open\.spotify\.com\/playlist\/|spotify:playlist:)([A-Za-z0-9]{22})(?:[/?#].*)?$/)?.[1];
}

async function metadata(api, pid, watch = false) {
  const fields = 'snapshot_id,name,owner(display_name,id),images(url)' + (watch ? ',tracks(total),items(total)' : '');
  const data = await api(`/playlists/${pid}?fields=${fields}`);
  if (!data.snapshot_id) throw new Problem('Spotify did not return the playlist snapshot', 502);
  return {
    snap: data.snapshot_id, name: data.name || 'Playlist',
    owner: data.owner?.display_name || data.owner?.id || '',
    coverUrl: data.images?.find(image => typeof image?.url === 'string' && image.url.startsWith('https://'))?.url || '',
    total: data.items?.total ?? data.tracks?.total ?? null,
  };
}

export async function spotifyPlaylists(api) {
  let next = '/me/playlists?limit=50';
  const list = [];
  while (next) {
    const data = await api(next);
    list.push(...data.items.filter(Boolean).map(p => ({
      id: p.id, name: p.name, collaborative: p.collaborative, owner: p.owner?.id,
    })));
    next = data.next;
  }
  return list;
}

const itemFields = 'uri,id,name,artists(name),album(name,images(url)),duration_ms,explicit,linked_from(uri)';
async function itemsPage(api, pid, offset, endpoint) {
  const get = suffix => api(`/playlists/${pid}/${suffix}?limit=50&offset=${offset}&fields=next,total,items(added_at,added_by(id),item(${itemFields}),track(${itemFields}))`);
  try {
    return [await get(endpoint), endpoint];
  } catch (e) {
    if (endpoint !== 'items' || !fallbackStatus(e)) throw e;
    return [await get('tracks'), 'tracks'];
  }
}

export const mirror = (db, pid) => rows(db, 'SELECT json FROM items WHERE pid=? ORDER BY pos', pid).then(r => r.map(x => JSON.parse(x.json)));
const stagePage = (db, pid, items) => query(db, `INSERT OR REPLACE INTO scan_items (pid,pos,key,json)
  SELECT ?, value->>'pos', value->>'key', value FROM json_each(?)`, pid, JSON.stringify(items));

async function removedMessages(db, pid, snapshot) {
  const previous = await rows(db, `WITH archived AS (
      SELECT DISTINCT t.value AS key FROM archive a, json_each(a.json,'$.tkeys') t
      WHERE a.pid=?1 AND a.test=0 AND coalesce(a.json->>'singleTrack',0)=0
    ), previous AS (
      SELECT i.key,i.json,i.pos,i.json->>'by' AS sender,
        row_number() OVER (PARTITION BY i.key,i.json->>'by' ORDER BY i.pos) AS copy
      FROM items i JOIN msg_keys k ON k.pid=i.pid AND k.key=i.key
      LEFT JOIN archived a ON a.key=i.key
      WHERE i.pid=?1 AND k.kind='msg' AND a.key IS NULL
    ), remaining AS (
      SELECT key,json->>'by' AS sender,count(*) AS copies FROM scan_items
      WHERE pid=?1 AND key IN (SELECT key FROM previous) GROUP BY key,sender
    )
    SELECT p.json,p.copy>coalesce(r.copies,0) AS missing
    FROM previous p LEFT JOIN remaining r ON r.key=p.key AND r.sender IS p.sender
    ORDER BY p.pos`, pid);
  const deletedAt = Date.now();
  return group(previous.map(row => ({ ...JSON.parse(row.json), missing: !!row.missing })))
    .filter(message => message.tracks.some(track => track.missing))
    .map(message => {
      const tracks = message.tracks.map(({ missing, ...track }) => track);
      return { id: `spotify|${pid}|${snapshot}|${tracks[0].pos}`,
        ...message, tracks, tkeys: tracks.map(keyOf), observed: true, deletedAt };
    });
}

// Complete personal playlists in one check. Larger ones resume by snapshot and offset.
export async function syncPlaylist(db, api, settings, me, assertLease) {
  const pid = settings.pid;
  const before = await metadata(api, pid);
  const [existing, progress] = (await db.batch([
    query(db, 'SELECT snap,name,owner,cover_url FROM playlists WHERE pid=?', pid),
    query(db, 'SELECT * FROM scans WHERE pid=?', pid),
  ])).map(r => r.results[0]);
  if (existing?.snap === before.snap) {
    if (existing.name !== before.name || existing.owner !== before.owner || existing.cover_url !== before.coverUrl) {
      await assertLease();
      await query(db, 'UPDATE playlists SET name=?,owner=?,cover_url=? WHERE pid=? AND snap=?',
        before.name, before.owner, before.coverUrl, pid, before.snap).run();
    }
    return { ...before, ready: true };
  }

  const continuing = progress?.snap === before.snap;
  let offset = continuing ? progress.offset : 0;
  let endpoint = 'items', finished = false;
  const batch = continuing ? [] : [query(db, 'DELETE FROM scan_items WHERE pid=?', pid)];
  for (let page = 0; page < 8; page++) {
    let data;
    [data, endpoint] = await itemsPage(api, pid, offset, endpoint);
    if (!Array.isArray(data.items)) throw new Problem('Spotify did not return playlist items', 502);
    const observedAt = Date.now();
    const mapped = data.items.map((entry, i) => {
      const t = entry?.item || entry?.track;
      if (!t?.uri) return { pos: offset + i, uri: null, key: '', ts: 0 };
      const track = { ...slim(t), at: entry.added_at, ts: Date.parse(entry.added_at) || 0, by: entry.added_by?.id || '', pos: offset + i };
      return { ...track, key: keyOf(track), recent: track.ts > observedAt - DAY };
    });
    batch.push(stagePage(db, pid, mapped));
    offset += data.items.length;
    finished = !data.next;
    if (finished) break;
    if (!data.items.length) throw new Problem('Spotify returned an empty intermediate page', 502);
  }
  await assertLease();
  if (!finished) {
    await db.batch([...batch, query(db, 'INSERT OR REPLACE INTO scans VALUES (?,?,?)', pid, before.snap, offset)]);
    return { ...before, ready: false };
  }
  if ((await metadata(api, pid)).snap !== before.snap) return { ...before, ready: false };
  await assertLease();
  await db.batch(batch);
  const recent = existing ? await rows(db, `SELECT i.json FROM scan_items i
    WHERE i.pid=? AND i.json->>'recent'=1 AND NOT EXISTS (SELECT 1 FROM msg_keys m WHERE m.pid=i.pid AND m.key=i.key)
    ORDER BY i.pos`, pid) : [];
  const removed = existing ? await removedMessages(db, pid, before.snap) : [];
  const notifications = group(recent.map(row => JSON.parse(row.json))).filter(m => m.by && m.by !== me.id).map(message => {
    const name = settings.friendName || 'Friend';
    return outbox(db, crypto.randomUUID(), {
      title: name + ' sent a message', body: message.tracks.map(t => t.name).join(' · '),
      route: { view: 'messages', pid, message: message.key },
    });
  });
  await db.batch([
    ...(removed.length ? [query(db, `INSERT OR IGNORE INTO archive (id,pid,json,test)
      SELECT value->>'id',?,json_remove(value,'$.id'),0 FROM json_each(?)`, pid, JSON.stringify(removed))] : []),
    query(db, `INSERT OR IGNORE INTO msg_keys
      SELECT pid,key,CASE WHEN json->>'recent'=1 THEN 'msg' ELSE 'song' END
      FROM scan_items WHERE pid=? AND key<>''`, pid),
    query(db, `INSERT INTO items (pid,pos,key,json) SELECT pid,pos,key,json_remove(json,'$.recent') FROM scan_items WHERE pid=?
      ON CONFLICT(pid,pos) DO UPDATE SET key=excluded.key,json=excluded.json WHERE items.json<>excluded.json`, pid),
    query(db, 'DELETE FROM items WHERE pid=? AND pos>=?', pid, offset),
    query(db, `INSERT INTO playlists (pid,name,snap,owner,cover_url,seen)
      VALUES (?,?,?,?,?,(SELECT coalesce(max(json->>'ts'),0) FROM scan_items WHERE pid=?))
      ON CONFLICT(pid) DO UPDATE SET name=excluded.name,snap=excluded.snap,owner=excluded.owner,cover_url=excluded.cover_url`,
      pid, before.name, before.snap, before.owner, before.coverUrl, pid),
    query(db, 'DELETE FROM scan_items WHERE pid=?', pid),
    query(db, 'DELETE FROM scans WHERE pid=?', pid),
    ...notifications,
  ]);
  return { ...before, ready: true };
}

export async function addWatch(db, api, value, minutes) {
  const id = parsePlaylist(value);
  if (!id) throw new Problem('Enter a Spotify playlist link');
  const p = await metadata(api, id, true);
  await query(db, `INSERT OR IGNORE INTO watch (id,name,owner,snap,total,next_check,cover_url)
    VALUES (?,?,?,?,?,?,?)`, id, p.name, p.owner, p.snap, p.total, nextCheckAt(minutes), p.coverUrl).run();
}

export async function watchTracks(db, api, id, offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Problem('Invalid playlist offset');
  const watch = await query(db, 'SELECT id FROM watch WHERE id=?', id).first();
  if (!watch) throw new Problem('This playlist is no longer watched', 404);
  const [data] = await itemsPage(api, id, offset, 'items');
  if (!Array.isArray(data.items)) throw new Problem('Spotify did not return playlist items', 502);
  const tracks = data.items.flatMap((entry, i) => {
    const track = entry?.item || entry?.track;
    return track?.uri ? [{ ...slim(track), pos: offset + i, ts: Date.parse(entry.added_at) || 0 }] : [];
  });
  return { tracks, nextOffset: data.next && data.items.length ? offset + data.items.length : null };
}

export async function checkWatches(db, api, { minutes, checkAt, force }) {
  const due = await rows(db, 'SELECT * FROM watch WHERE ? OR next_check<=? ORDER BY next_check LIMIT 10', +force, checkAt);
  for (const old of due) {
    const next = nextCheckAt(old.check_min ?? minutes, checkAt);
    try {
      const p = await metadata(api, old.id, true);
      const diff = p.total == null || old.total == null ? null : p.total - old.total;
      const fresh = old.snap && p.snap !== old.snap && (diff === null || diff > 0)
        ? (diff === null ? 'Updated' : `${diff} new song${diff === 1 ? '' : 's'}`) : '';
      const now = Date.now();
      await db.batch([
        query(db, `UPDATE watch SET name=?,owner=?,snap=?,total=?,next_check=?,cover_url=?,problem='',
          fresh=CASE WHEN ?<>'' THEN ? ELSE fresh END, changed_at=CASE WHEN ?<>'' THEN ? ELSE changed_at END WHERE id=?`,
          p.name, p.owner, p.snap, p.total, next, p.coverUrl, fresh, fresh, fresh, now, old.id),
        ...(fresh ? [outbox(db, crypto.randomUUID(), {
          title: diff === null ? p.name + ' updated' : p.name + ': ' + fresh,
          body: p.owner, route: { watch: old.id }, tag: 'watch-' + old.id,
        })] : []),
      ]);
    } catch (e) {
      if ([401, 429, 503].includes(e.status)) throw e;
      if (old.problem !== e.message) await log(db, 'Watch check for ' + old.name + ': ' + e.message, 'warn').run();
      await query(db, 'UPDATE watch SET next_check=?,problem=? WHERE id=?', next, e.message, old.id).run();
    }
  }
}
