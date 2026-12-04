import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const owner = 'pete', friend = 'friend';
const pid = 'P'.repeat(22), watchId = 'W'.repeat(22);
const uri = ch => 'spotify:track:' + ch.repeat(22);
const track = (ch, name, time, by = owner) => ({ added_at: new Date(time).toISOString(), added_by: { id: by },
  item: { uri: uri(ch), id: ch.repeat(22), name, artists: [{ name: 'Example Artist' }] } });
const start = Date.now();
let playlist = [track('A', 'Protected song', start - 25 * 3600_000)];
let snapshot = 1, watchVersion = 1, watchTotal = 10, mutations = [], fcm = [], requests = [];
let refreshFailure = false, brokenWrite = false, badVerify = false, expiredSub = false;
const vapid = crypto.createECDH('prime256v1');
vapid.generateKeys();
const browser = crypto.createECDH('prime256v1');
browser.generateKeys();
const gen = () => crypto.randomBytes(32).toString('base64url');
const setupKey = gen();
const setupHash = crypto.createHash('sha256').update(setupKey).digest('hex');
const json = Response.json;

const output = await mkdtemp(join(tmpdir(), 'mixtape-worker-'));
const root = fileURLToPath(new URL('../', import.meta.url));
execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', output],
  { cwd: root, stdio: 'inherit' });

const mf = new Miniflare(convertV4MiniflareOptions({
  modules: true, script: (await readFile('/tmp/mixtape-bundle/index.js','utf8')).replace(/^\/\/# sourceMappingURL=.*$/m, ''), compatibilityDate: '2026-12-03', compatibilityFlags: ['fetch_redirect_error'],
  d1Databases: ['DB'], bindings: {
    SETUP_KEY_HASH: setupHash, SPOTIFY_CLIENT_ID: 'public-client-id',
    VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
    VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'), VAPID_SUBJECT: 'mailto:test@example.test',
  },
  outboundService: async req => {
    const url = new URL(req.url);
    requests.push([req.method, url.hostname, url.pathname]);
    if (url.hostname === 'accounts.spotify.com') {
      const form = new URLSearchParams(await req.text());
      if (form.get('grant_type') === 'refresh_token') {
        if (refreshFailure) return json({ error: 'invalid_grant' }, { status: 400 });
        return json({ access_token: 'refreshed', refresh_token: 'rotated', expires_in: 3600 });
      }
      const read = 'user-read-private playlist-read-private playlist-read-collaborative';
      return json({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600,
        scope: form.get('code') === 'live' ? read + ' playlist-modify-private playlist-modify-public' : read });
    }
    if (url.hostname === 'fcm.googleapis.com') {
      if (expiredSub) return new Response(null, { status: 410 });
      assert.equal(req.headers.get('content-encoding'), 'aes128gcm');
      assert.match(req.headers.get('authorization'), /^vapid /);
      const raw = Buffer.from(await req.arrayBuffer());
      const salt = raw.subarray(0, 16);
      const sender = raw.subarray(21, 86), ecdh = browser.computeSecret(sender);
      const auth = Buffer.alloc(16, 1);
      const derive = (ikm, key, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, key, info, len));
      const msgKey = derive(ecdh, auth, Buffer.concat([Buffer.from('WebPush: info\0'), browser.getPublicKey(), sender]), 32);
      const cek = derive(msgKey, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
      const nonce = derive(msgKey, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
      const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
      d.setAuthTag(raw.subarray(-16));
      const plaintext = Buffer.concat([d.update(raw.subarray(86,-16)), d.final()]);
      fcm.push(JSON.parse(plaintext.subarray(0,plaintext.lastIndexOf(2)).toString()));
      return new Response(null, { status: 201 });
    }
    if (url.pathname === '/v1/me') return json({ id: owner, display_name: 'Pete' });
    if (url.pathname === '/v1/me/playlists') return json({ items: [{ id: pid, name: 'Mixtape', owner: { id: owner } }] });
    if (url.pathname === '/v1/playlists/' + watchId) return json({ name: 'Road Trip', snapshot_id: String(watchVersion), items: { total: watchTotal } });
    if (url.pathname === '/v1/playlists/' + pid) return json({ name: 'Mixtape', snapshot_id: String(snapshot) });
    if (url.pathname === '/v1/playlists/' + pid + '/items') {
      if (req.method === 'GET') {
        const offset = Number(url.searchParams.get('offset'));
        return json({ next: playlist.length > offset+50 ? 'more' : null, items: playlist.slice(offset,offset+50) });
      }
      const body = await req.json();
      mutations.push([req.method, body]);
      if (req.method === 'POST') {
        snapshot++;
        for (const u of body.uris) playlist.push(track(u.at(-1), u.at(-1) === 'B' ? 'Tonight' : 'See You', Date.now()));
        if (brokenWrite) return json({}, { status: 503 });
        if (badVerify) playlist.reverse();
        return json({ snapshot_id: String(snapshot) });
      }
      assert.equal(body.snapshot_id, String(snapshot));
      const removing = new Set(body.items.map(t => t.uri));
      playlist = playlist.filter(t => !removing.has(t.item.uri));
      return json({ snapshot_id: String(++snapshot) });
    }
    if (url.pathname === '/v1/search') return json({ tracks: { items: [track('C','See the Sky', Date.now()).item] } });
    throw new Error('Unmocked API call');
  },
}));
const origin = 'https://petegreer.github.io';
let key = setupKey;
const call = async (path, method = 'GET', body, expected = 200, requestOrigin = origin) => {
  const res = await mf.dispatchFetch('http://example.test/api' + path, {
    method, headers: { Origin: requestOrigin, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  const data = await res.json();
  assert.equal(res.status, expected, JSON.stringify(data));
  return data;
};
const tick = async () => {
  await (await mf.getWorker()).scheduled({ scheduledTime: Date.now(), cron: '* * * * *' });
};
const auth = (code = 'read') => call('/spotify/connect','POST',{
  code, live: code === 'live', redirect_uri: origin + '/playlist-messages/', code_verifier:'v'.repeat(64),
});
const send = (id, t, chars = 'B') => call('/queue','POST',{ type:'add', id, test:t, pid, tracks:[...chars].map(ch => ({ uri:uri(ch),name:ch === 'B' ? 'Tonight' : 'See You' })) },201);
const id = () => crypto.randomUUID();
try {
  const db = await mf.getD1Database('DB');
  const migration = await readFile(join(root, 'migrations/0001_background.sql'),'utf8');
  await db.batch(migration.replace(/^--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean).map(s=>db.prepare(s)));
  await call('/state','GET',null,401);
  const setup = await call('/setup','POST',null,201);
  await call('/setup','POST',null,409);
  key = setup.appKey;
  await call('/state','GET',null,403,'https://elsewhere.example');
  assert.equal((await call('/state')).settings.testMode, true);
  const previousMessage = track('R','Yesterday’s message',start-26*3600_000,friend);
  playlist.push(previousMessage);
  await call('/migrate','POST',{settings:{pid,standDownSec:300},playlists:{
    [pid]:{msgKeys:[previousMessage.item.uri + '|' + previousMessage.added_at],songKeys:[]},
  }});
  await auth();
  await call('/push/subscribe','POST',{ subscription:{ endpoint:'https://fcm.googleapis.com/wp/send/fixture',
    keys:{ p256dh:browser.getPublicKey().toString('base64url'), auth:Buffer.alloc(16,1).toString('base64url') } } });
  await tick();
  let state = await call('/state');
  assert.equal(state.songs[0].name,'Protected song');
  assert.equal(state.messages.length,1);
  assert.equal(state.messages[0].tracks[0].name,'Yesterday’s message');
  assert(state.lastCron.at);
  playlist.push(track('A','Protected song',start-5000,friend),track('D','Sunshine',start-3000,friend));
  snapshot++;
  await tick();
  assert.deepEqual(fcm.at(-1).title,'Friend sent a message');
  assert.equal(fcm.at(-1).body,'Protected song · Sunshine');
  const message = (await call('/state')).messages.at(-1);
  assert.equal(fcm.at(-1).route.message,message.key);
  let test = await send(id(), true);
  assert(test.due >= Date.now()+299_000);
  await tick();
  assert.equal(mutations.length,0);
  assert.equal((await call('/state')).queue.find(o=>o.id===test.id).status,'pending');
  await db.prepare("UPDATE queue SET due=? WHERE id=?").bind(Date.now()-1,test.id).run();
  await tick();
  assert.equal(fcm.at(-1).title,'Message checked');
  assert.equal((await call('/state')).queue.find(o=>o.id===test.id).check,'checked');
  assert.equal(mutations.length,0);
  let cancelled = await send(id(), true);
  await call('/queue/'+cancelled.id+'/cancel','POST');
  await tick();
  assert.equal((await call('/state')).queue.find(o=>o.id===cancelled.id).status,'cancelled');
  await call('/watch','POST',{ link:'https://open.spotify.com/playlist/'+watchId });
  watchVersion++; watchTotal+=2;
  await db.prepare('UPDATE watch SET next_check=0').run();
  await tick();
  assert.equal(fcm.at(-1).title,'Road Trip: 2 new songs');
  await call('/settings','POST',{testMode:false},400);
  await auth('live');
  const live = await send(id(),false,'CB');
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(live.id).run();
  await tick();
  assert.equal(mutations.length,1);
  assert.deepEqual(mutations[0][1].uris,[uri('C'),uri('B')]);
  assert.equal((await call('/state')).queue.find(o=>o.id===live.id).check,'checked');
  const del = await call('/queue','POST',{ id:id(), type:'del', pid, key:message.key, test:false },201);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(del.id).run();
  await tick();
  assert.deepEqual(mutations.at(-1)[1].items,[{uri:uri('D')}]);
  assert.equal(playlist.filter(t=>t.item.uri===uri('A')).length,2);
  const archive = (await call('/state')).messages.find(m=>m.deleted);
  assert.equal(archive.check,'checked');
  assert.deepEqual(archive.kept,['Protected song']);
  brokenWrite = true;
  const uncertain = await send(id(),false);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(uncertain.id).run();
  await tick();
  const afterUncertain = mutations.length;
  await tick();
  assert.equal(mutations.length,afterUncertain);
  assert.equal((await call('/state')).queue.find(o=>o.id===uncertain.id).status,'failed');
  brokenWrite = false;
  badVerify = true;
  const bad = await send(id(),false,'B');
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(bad.id).run();
  await tick();
  assert.match((await call('/state')).queue.find(o=>o.id===bad.id).check,/did not match/);
  await call('/settings','POST',{testMode:true});
  await db.prepare("UPDATE kv SET v=json_set(v,'$.expires',0) WHERE k='tokens'").run();
  await tick();
  const tokens = () => db.prepare("SELECT v FROM kv WHERE k='tokens'").first('v').then(JSON.parse);
  assert.equal((await tokens()).refresh,'rotated');
  refreshFailure=true;
  await db.prepare("UPDATE kv SET v=json_set(v,'$.expires',0) WHERE k='tokens'").run();
  await tick();
  assert.equal(fcm.at(-1).title,'Sign in again');
  const count = fcm.length;
  await tick();
  assert.equal(fcm.length,count);
  const log = await call('/log');
  assert(log.some(row=>row.msg.includes('zero Spotify writes')));
  assert(!JSON.stringify(log).includes(key));
  assert(!JSON.stringify(await call('/state')).includes('rotated'));
  expiredSub = true;
  await call('/push/test','POST',null,202);
  for (let i = 0; i < 10 && (await call('/state')).pushEnabled; i++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    await tick();
  }
  assert.equal((await call('/state')).pushEnabled,false);
  console.log('Worker integration passed: private setup, CORS, baseline, grouped encrypted push, test stand-down, cancel, watch, live ordered add, protected duplicate delete, failed-write verification, no add replay, refresh rotation and expiry push.');
} catch (e) {
  console.error('Observed mock traffic', requests);
  throw e;
} finally {
  await mf.dispose();
  await rm(output, { recursive: true, force: true });
}
