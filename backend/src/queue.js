import { group, keyOf, trackUri } from '../../shared.js';
import { log, outbox, Problem, query, rows } from './db.js';
import { mirror, syncPlaylist } from './playlists.js';
import { fallbackStatus } from './spotify.js';
import { rememberReading } from './search.js';

export const unpack = row => ({ ...JSON.parse(row.json), id: row.id, type: row.type, pid: row.pid, due: row.due,
  status: row.status, test: !!row.test, check: row.check_result });
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
const trackIdentity = t => JSON.stringify([keyOf(t), t.by]);

export async function conversation(db, pid, settings, me) {
  const result = await db.batch([
    query(db, `SELECT i.json,m.kind,c.result AS check_result FROM items i
      LEFT JOIN msg_keys m ON (m.pid=i.pid AND m.key=i.key)
      LEFT JOIN item_checks c ON (c.pid=i.pid AND c.key=i.key)
      WHERE i.pid=? AND i.key<>'' ORDER BY i.pos`, pid),
    query(db, 'SELECT json FROM archive WHERE pid=?', pid),
    query(db, 'SELECT id,at,json FROM test_sent WHERE pid=?', pid),
    query(db, 'SELECT name,seen,owner,cover_url FROM playlists WHERE pid=?', pid),
  ]);
  const playlist = result[3].results[0];
  const archive = result[1].results.map(x => ({ ...JSON.parse(x.json), deleted: true }));
  const items = result[0].results.map(row => ({ ...JSON.parse(row.json), kind: row.kind, check: row.check_result }));
  const testMode = settings.testMode !== false;
  const hidden = new Set(), simulatedMessages = new Set();
  for (const entry of archive) {
    if (entry.isTest || entry.singleTrack || (entry.test && !testMode)) continue;
    for (const key of entry.tkeys || entry.tracks.map(keyOf)) {
      hidden.add(key);
      if (entry.test) simulatedMessages.add(key);
    }
  }
  const copies = new Map();
  for (const t of items) copies.set(keyOf(t), (copies.get(keyOf(t)) || 0) + 1);
  const simulatedTracks = testMode ? archive.filter(a => a.test && a.singleTrack).flatMap(a => a.tracks) : [];
  const hiddenCopies = new Set(simulatedTracks.map(t => copies.get(keyOf(t)) > 1 ? keyOf(t) + '|' + t.pos : keyOf(t)));
  for (const track of items) {
    const key = keyOf(track);
    if (simulatedMessages.has(key) || hiddenCopies.has(key) || hiddenCopies.has(key + '|' + track.pos)) track.hiddenInTest = true;
  }
  const visible = t => !t.hiddenInTest && !hidden.has(keyOf(t));
  const tests = result[2].results.map(x => ({ ...JSON.parse(x.json), by: me?.id, first: x.at, last: x.at, key: x.id, test: true }));
  const messages = group(items.filter(t => t.kind === 'msg' && visible(t)));
  const songs = items.filter(t => t.kind !== 'msg' && visible(t));
  for (const m of messages) {
    const checks = m.tracks.map(t => t.check).filter(Boolean);
    m.check = checks.find(c => c !== 'checked') || checks[0];
  }
  const wholeDeletes = new Map(archive.filter(m => !m.observed && !m.singleTrack && (!m.test || testMode))
    .map(m => [m.key, m]));
  const observed = archive.filter(m => m.observed && !wholeDeletes.has(m.key));
  const preservedTracks = new Set([...wholeDeletes.values(), ...observed].flatMap(m => m.tkeys || m.tracks.map(keyOf)));
  const history = archive.filter(m => !m.observed && !(m.singleTrack && m.tracks.every(t => preservedTracks.has(keyOf(t)))));
  const present = new Map();
  if (observed.length) {
    for (const t of items) {
      if (t.kind !== 'msg') continue;
      const id = trackIdentity(t);
      if (!present.has(id)) present.set(id, []);
      present.get(id).push(t);
    }
  }
  for (const record of observed) {
    const tracks = record.tracks.map(t => {
      const current = present.get(trackIdentity(t))?.shift();
      return current ? { ...current, removed: !!current.hiddenInTest } : { ...t, removed: true };
    });
    const deleted = tracks.every(t => t.removed);
    history.push({ ...record, tracks, deleted, partiallyDeleted: !deleted && tracks.some(t => t.removed),
      simulatedRemoval: tracks.some(t => t.hiddenInTest) });
  }
  return { items, messages: messages.concat(tests, history).sort((a,b) => a.first - b.first), songs,
    plName: playlist?.name || '', plOwner: playlist?.owner || '', plCover: playlist?.cover_url || '', seen: playlist?.seen || 0 };
}

export async function enqueue(db, settings, me, input) {
  const pid = settings.pid;
  if (!pid || pid !== input.pid || !me) throw new Problem('Choose the shared playlist first');
  const id = input.id;
  if (!/^[\w-]{16,64}$/.test(id || '') || !['add', 'del'].includes(input.type)) throw new Problem('Invalid queued action');
  const found = await query(db, 'SELECT * FROM queue WHERE id=?', id).first();
  if (found) return unpack(found);
  let op, test = settings.testMode !== false;
  if (input.type === 'add') {
    if (!Array.isArray(input.tracks) || !input.tracks.length || input.tracks.length > 600 ||
        !input.tracks.every(t => trackUri(t?.uri) && typeof t.name === 'string')) {
      throw new Problem('Choose between 1 and 600 Spotify tracks');
    }
    const tracks = input.tracks.map(t => ({
      id: t.uri.split(':').at(-1), uri: t.uri, name: t.name.slice(0, 512), artist: String(t.artist || '').slice(0, 512),
    }));
    op = { tracks, uris: tracks.map(t => t.uri) };
  } else if (typeof input.trackKey === 'string') {
    if (!Number.isSafeInteger(input.trackPos) || input.trackPos < 0) throw new Problem('Invalid playlist position');
    const stored = await query(db, 'SELECT json FROM items WHERE pid=? AND pos=? AND key=?',
      pid, input.trackPos, input.trackKey).first('json');
    if (!stored) throw new Problem('That song moved. Refresh the playlist and select it again.', 409);
    const track = JSON.parse(stored);
    if (!trackUri(track.uri)) throw new Problem('Spotify cannot remove this track from Weather');
    const date = track.ts || Date.now();
    op = { singleTrack: true, key: 'track|' + id, by: track.by, first: date, last: date,
      tracks: [track], tkeys: [keyOf(track)], isTest: false };
  } else {
    const state = await conversation(db, pid, settings, me);
    const msg = state.messages.find(m => m.key === input.key && !m.deleted);
    if (!msg) throw new Problem('That message is no longer available', 409);
    op = { key: msg.key, by: msg.by, first: msg.first, last: msg.last,
      tracks: msg.tracks, tkeys: msg.tracks.map(keyOf), isTest: !!msg.test };
    test ||= op.isTest;
  }
  if (input.test !== test && !(input.type === 'del' && op.isTest)) {
    throw new Problem('Test mode changed. Review this action again.', 409);
  }
  const now = Date.now();
  const verb = input.type === 'add' ? 'Send' : op.singleTrack ? 'Remove' : 'Delete';
  op.label = verb + ' “' + op.tracks.map(t => t.name).join(' · ').slice(0, 110) + '”';
  const due = now + settings.standDownSec * 1000;
  const learning = input.type === 'add' ? await rememberReading(db, input.reading, input.tracks) : [];
  const [queued] = await db.batch([
    query(db, `INSERT INTO queue (id,type,pid,due,json,status,test,created,updated)
      VALUES (?,?,?,?,?,'pending',?,?,?) RETURNING *`, id, input.type, pid, due, JSON.stringify(op), +test, now, now),
    ...learning,
  ]);
  return unpack(queued.results[0]);
}

async function finish(db, op, check, extras = []) {
  const ok = check === 'checked';
  const title = ok ? (op.type === 'add' ? 'Message checked' : 'Delete checked') :
    (op.type === 'add' ? 'Send needs attention' : 'Delete needs attention');
  const message = op.type === 'add' ? op.sentKeys?.[0] : op.key;
  await db.batch([
    ...extras,
    ...(op.type === 'add' && !op.test && op.sentKeys?.length ? [
      query(db, `INSERT OR REPLACE INTO item_checks SELECT ?,value,? FROM json_each(?)`,
        op.pid, check, JSON.stringify(op.sentKeys)),
    ] : []),
    query(db, 'UPDATE queue SET status=?,check_result=?,json=?,updated=? WHERE id=?',
      ok ? 'done' : 'failed', check, JSON.stringify(op), Date.now(), op.id),
    log(db, op.label.split(' “')[0] + ': ' + (ok ? 'checked' : check) +
      (op.test ? '. Test mode, zero Spotify writes.' : '.'), ok ? 'info' : 'warn'),
    outbox(db, 'queue-' + op.id, { title, body: ok ? (op.test ? op.label + ' · Test mode' : op.label) : check,
      route: { view: 'messages', pid: op.pid, message }, tag: 'queue-' + op.id }),
  ]);
}

function archive(db, op, check) {
  const record = { key: op.key, by: op.by, first: op.first, last: op.last, tracks: op.tracks,
    tkeys: op.tkeys, deletedAt: Date.now(), test: op.test, isTest: !!op.isTest,
    singleTrack: !!op.singleTrack, kept: op.kept || [], check };
  return query(db, 'INSERT OR REPLACE INTO archive (id,pid,json,test) VALUES (?,?,?,?)',
    op.id, op.pid, JSON.stringify(record), +op.test);
}

async function runTest(db, op) {
  if (op.type === 'add') {
    const at = Date.now();
    const checks = await db.batch([
      query(db, 'INSERT OR IGNORE INTO test_sent (id,pid,at,json) VALUES (?,?,?,?)',
        'test|' + op.id, op.pid, at, JSON.stringify({ tracks: op.tracks, check: 'checked' })),
      query(db, 'SELECT json FROM test_sent WHERE id=?', 'test|' + op.id),
    ]);
    op.sentKeys = ['test|' + op.id];
    const actual = JSON.parse(checks[1].results[0].json).tracks.map(t => t.uri);
    await finish(db, op, same(actual, op.uris) ? 'checked' : 'The saved test titles did not match');
    return;
  }
  await db.batch([
    archive(db, op, 'checked'),
    ...(op.isTest ? [query(db, 'DELETE FROM test_sent WHERE id=? AND pid=?', op.key, op.pid)] : []),
  ]);
  const [saved, remaining] = await db.batch([
    query(db, 'SELECT 1 FROM archive WHERE id=?', op.id),
    query(db, 'SELECT 1 FROM test_sent WHERE id=? AND pid=?', op.key, op.pid),
  ]);
  const checked = saved.results.length && (!op.isTest || !remaining.results.length);
  await finish(db, op, checked ? 'checked' : 'Could not verify the saved test deletion');
}

function planDelete(op, items) {
  const selected = new Map();
  for (const t of op.tracks) {
    const key = trackIdentity(t);
    selected.set(key, (selected.get(key) || 0) + 1);
  }
  const outside = new Map(), targets = new Set();
  for (const item of items) {
    const key = trackIdentity(item);
    if (selected.get(key) > 0) {
      selected.set(key, selected.get(key) - 1);
      targets.add(item.uri);
    } else if (item.uri) outside.set(item.uri, (outside.get(item.uri) || 0) + 1);
  }
  op.removing = [...targets].filter(uri => trackUri(uri) && !outside.has(uri));
  op.keptCounts = Object.fromEntries([...targets].filter(uri => outside.has(uri)).map(uri => [
    uri, items.filter(t => t.uri === uri).length,
  ]));
  op.kept = [...new Set(op.tracks.filter(t => outside.has(t.uri) || !trackUri(t.uri)).map(t => t.name))];
}

async function mutate(api, op, assertLease) {
  const adding = op.type === 'add';
  const list = adding ? op.uris : op.removing;
  for (let i = 0; i < list.length; i += 100) {
    const part = list.slice(i, i + 100);
    const method = adding ? 'POST' : 'DELETE';
    const tracks = part.map(uri => ({ uri }));
    let response;
    try {
      response = await api(`/playlists/${op.pid}/items`, { method, assertLease,
        body: adding ? { uris: part } : { items: tracks, snapshot_id: op.writeSnap } });
    } catch (e) {
      if (!fallbackStatus(e) || e.message === 'Spotify writes are disabled') throw e;
      response = await api(`/playlists/${op.pid}/tracks`, { method, assertLease,
        body: adding ? { uris: part } : { tracks, snapshot_id: op.writeSnap } });
    }
    if (!adding && response.snapshot_id) op.writeSnap = response.snapshot_id;
  }
}

async function verify(db, api, op, settings, me, assertLease) {
  const synced = await syncPlaylist(db, api, { ...settings, pid: op.pid }, me, assertLease);
  if (!synced.ready) return;
  const items = await mirror(db, op.pid);
  let check = 'checked', extras = [];
  if (op.type === 'add') {
    const tail = items.slice(-op.uris.length);
    if (synced.snap === op.beforeSnap || !same(tail.map(t => t.uri), op.uris) || tail.some(t => t.by && t.by !== me.id)) {
      check = 'The playlist tail did not match the sent songs in order';
    } else op.sentKeys = tail.map(keyOf);
  } else {
    const present = new Map();
    for (const t of items) if (t.uri) present.set(t.uri, (present.get(t.uri) || 0) + 1);
    if (op.removing.some(uri => present.has(uri))) check = 'Some targeted tracks are still on the playlist';
    else if (Object.entries(op.keptCounts).some(([uri, count]) => (present.get(uri) || 0) < count)) {
      check = 'A copy of a protected track is missing';
    } else if (op.singleTrack && Object.keys(op.keptCounts).length) {
      check = 'This track appears more than once. All copies were kept.';
    }
    if (check === 'checked' || op.removing.some(uri => !present.has(uri))) {
      extras = [archive(db, op, op.writeProblem || check)];
    }
  }
  await assertLease();
  await finish(db, op, op.writeProblem || check, extras);
  return true;
}

export async function runQueue(db, api, settings, me, assertLease) {
  const tests = await rows(db, `SELECT * FROM queue WHERE test=1 AND
    (status='running' OR (status='pending' AND due<=?)) ORDER BY due LIMIT 3`, Date.now());
  for (const test of tests) {
    await assertLease();
    const claimed = await query(db, `UPDATE queue SET status='running',updated=?
      WHERE id=? AND status IN ('pending','running') RETURNING *`, Date.now(), test.id).first();
    if (claimed) await runTest(db, unpack(claimed));
  }

  if (!me) return;
  for (let i = 0; i < 2 && api.remaining() >= 22; i++) {
    const ready = await runLive(db, api, settings, me, assertLease);
    if (!ready) break;
  }
}

async function runLive(db, api, settings, me, assertLease) {
  const current = await query(db, `SELECT * FROM queue WHERE status IN ('running','verifying') AND test=0
    ORDER BY updated LIMIT 1`).first();
  if (current) {
    const op = unpack(current);
    if (op.status === 'running') op.writeProblem = 'The previous write was interrupted. Check the playlist before sending again.';
    try {
      return await verify(db, api, op, settings, me, assertLease);
    } catch (e) {
      if (Date.now() - current.updated > 10 * 60_000) {
        await finish(db, op, 'Could not verify the Spotify change: ' + e.message);
        return true;
      }
      throw e;
    }
  }
  const next = await query(db, `SELECT * FROM queue WHERE test=0 AND status='pending' AND due<=?
    ORDER BY due LIMIT 1`, Date.now()).first();
  if (!next || !me) return;
  const op = unpack(next);
  if (settings.testMode !== false) {
    await finish(db, op, 'Live action blocked while test mode is on');
    return;
  }
  if (op.type === 'del' && settings.pid !== op.pid) {
    await finish(db, op, 'Shared playlist changed before the delete');
    return;
  }
  const synced = await syncPlaylist(db, api, { ...settings, pid: op.pid }, me, assertLease);
  if (!synced.ready) return;
  op.beforeSnap = synced.snap;
  op.writeSnap = synced.snap;
  if (op.type === 'del') planDelete(op, await mirror(db, op.pid));
  await assertLease();
  const claimed = await query(db, `UPDATE queue SET status='running',json=?,updated=?
    WHERE id=? AND status='pending' RETURNING id`, JSON.stringify(op), Date.now(), op.id).first();
  if (!claimed) return;
  try {
    await mutate(api, op, assertLease);
  } catch (e) {
    op.writeProblem = e.message + '. Review Spotify before trying again.';
  }
  await query(db, "UPDATE queue SET status='verifying',json=?,updated=? WHERE id=?",
    JSON.stringify(op), Date.now(), op.id).run();
  return verify(db, api, op, settings, me, assertLease);
}
