import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import * as shared from '../../shared.js';

const { clean } = shared;
assert.equal(clean('Hey (I Miss You)'), 'hey i miss you');
assert.equal(clean('Thank You - Remastered 2011'), 'thank you');
assert.equal(clean('See You Soon (Live in Sydney)'), 'see you soon');

const owner = 'pete', friend = 'friend';
const pid = 'P'.repeat(22), watchId = 'W'.repeat(22);
const uri = ch => 'spotify:track:' + ch.repeat(22);
const track = (ch, name, time, by = owner) => ({ added_at: new Date(time).toISOString(), added_by: { id: by },
  item: { uri: uri(ch), id: ch.repeat(22), name, artists: [{ name: 'Example Artist' }] } });
const start = Date.now();
let playlist = [track('A', 'Protected song', start - 25 * 3600_000)];
let primaryCover = 'https://i.scdn.co/image/primary', watchCover = 'https://i.scdn.co/image/watch';
let snapshot = 1, watchVersion = 1, watchTotal = 10, mutations = [], fcm = [], requests = [];
const titleLookups = [];
const addTimes = [];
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
  modules: true, script: (await readFile(join(output, 'index.js'), 'utf8')).replace(/^\/\/# sourceMappingURL=.*$/m, ''), compatibilityDate: '2026-12-03', compatibilityFlags: ['fetch_redirect_error'],
  durableObjects: { SEND_CLOCK: { className: 'SendClock', useSQLite: true } },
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
      const update = JSON.parse(plaintext.subarray(0,plaintext.lastIndexOf(2)).toString());
      assert.equal(update.title,'Weather Update');
      assert.equal(update.body,undefined);
      fcm.push(update);
      return new Response(null, { status: 201 });
    }
    if (url.pathname === '/v1/me') return json({ id: owner, display_name: 'Pete' });
    if (url.pathname === '/v1/me/playlists') return json({ items: [{ id: pid, name: 'Mixtape', owner: { id: owner } }] });
    if (url.pathname === '/v1/playlists/' + watchId + '/items') {
      const offset = Number(url.searchParams.get('offset'));
      return json({ next: offset === 0 ? 'more' : null, items: [track('W', offset === 0 ? 'First watch track' : 'Next watch track', start)] });
    }
    if (url.pathname === '/v1/playlists/' + watchId) return json({ name: 'Road Trip', snapshot_id: String(watchVersion), items: { total: watchTotal }, images: [{ url: watchCover }] });
    if (url.pathname === '/v1/playlists/' + pid) return json({ name: 'Mixtape', snapshot_id: String(snapshot), owner: { display_name: 'Playlist owner' }, images: [{ url: primaryCover }] });
    if (url.pathname === '/v1/playlists/' + pid + '/items') {
      if (req.method === 'GET') {
        const offset = Number(url.searchParams.get('offset'));
        return json({ next: playlist.length > offset+50 ? 'more' : null, items: playlist.slice(offset,offset+50) });
      }
      const body = await req.json();
      mutations.push([req.method, body]);
      if (req.method === 'POST') {
        snapshot++;
        addTimes.push(Date.now());
        assert.equal(body.uris.length,1);
        const u = body.uris[0];
        playlist.splice(body.position,0,track(u.at(-1),u.at(-1)==='B'?'Tonight':'See You',Date.now()));
        if (brokenWrite) return json({}, { status: 503 });
        if (badVerify) playlist.reverse();
        return json({ snapshot_id: String(snapshot) });
      }
      assert.equal(body.snapshot_id, String(snapshot));
      const removing = new Set(body.items.map(t => t.uri));
      playlist = playlist.filter(t => !removing.has(t.item.uri));
      return json({ snapshot_id: String(++snapshot) });
    }
    if (url.pathname === '/v1/search') {
      const q = url.searchParams.get('q').toLowerCase();
      titleLookups.push(q);
      if (q.includes('provider busy')) return json({}, { status: 429, headers: { 'Retry-After': '2' } });
      if (q.includes('reckon')) {
        const trackResult = (ch, title, artist) => ({ ...track(ch,title,Date.now()).item, artists: [{ name: artist }] });
        const items = q.includes('adam craig') ? [trackResult('D', 'Reckon', 'Adam Craig')]
          : [trackResult('E', 'Reckon (More Words)', 'Unavailable Artist'), trackResult('F', 'Reckoner', 'Radiohead')];
        return json({ tracks: { items } });
      }
      if (q.includes('plain fixture')) {
        const named = q.includes('example artist');
        const item = track(named ? 'J' : 'K', named ? 'Plain Fixture' : 'Plain Fixture?', Date.now()).item;
        return json({ tracks: { items: [item] } });
      }
      const artistFixture = q.match(/^track:"(focused fixture|a longer fixture|trial[a-g])" artist:"example artist"$/);
      if (artistFixture) {
        return json({ tracks: { items: [track('L', artistFixture[1], Date.now()).item] } });
      }
      const title = q.includes('blue sky at night') ? 'Blue Sky at Night' :
        q.includes('see you tonight') ? 'See You Tonight Again' : 'See the Sky';
      return json({ tracks: { items: [track('C',title,Date.now()).item] } });
    }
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
let scheduledTime = Math.floor(Date.now()/60_000)*60_000 - 60_000;
const tick = async () => {
  const db = await mf.getD1Database('DB');
  for (let i = 0; i < 40; i++) {
    if (!await db.prepare("SELECT 1 FROM leases WHERE name='work'").first()) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  scheduledTime += 60_000;
  await (await mf.getWorker()).scheduled({ scheduledTime, cron: '* * * * *' });
};
const auth = (code = 'read') => call('/spotify/connect','POST',{
  code, live: code === 'live', redirect_uri: origin + '/playlist-messages/', code_verifier:'v'.repeat(64),
});
const send = (id, t, chars = 'B') => call('/queue','POST',{ type:'add', id, test:t, pid, tracks:[...chars].map(ch => ({ uri:uri(ch),name:ch === 'B' ? 'Tonight' : 'See You' })) },201);
const id = () => crypto.randomUUID();
try {
  const db = await mf.getD1Database('DB');
  for (const file of (await readdir(join(root, 'migrations'))).filter(name => name.endsWith('.sql')).sort()) {
    const migration = await readFile(join(root, 'migrations', file), 'utf8');
    await db.batch(migration.replace(/^--.*$/gm,'').split(';').map(s=>s.trim()).filter(Boolean).map(s=>db.prepare(s)));
  }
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
  assert.equal(state.plOwner, 'Playlist owner');
  assert.equal(state.plCover, primaryCover);
  primaryCover += '-updated';
  playlist.push(track('A','Protected song',start-5000,friend),track('D','Sunshine',start-3000,friend));
  snapshot++;
  await tick();
  const message = (await call('/state')).messages.at(-1);
  assert.equal(fcm.at(-1).route.message,message.key);
  let test = await send(id(), true);
  assert(test.due >= Date.now()+299_000);
  await tick();
  assert.equal(mutations.length,0);
  assert.equal((await call('/state')).queue.find(o=>o.id===test.id).status,'pending');
  await db.prepare("UPDATE queue SET due=? WHERE id=?").bind(Date.now()-1,test.id).run();
  await tick();
  assert.equal(fcm.at(-1).tag,'queue-' + test.id);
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
  assert.equal(fcm.at(-1).route.watch,watchId);
  assert.equal((await call('/state')).watch[0].coverUrl, watchCover);
  assert.equal((await call('/state')).plCover, primaryCover);
  watchCover += '-updated';
  const watchPage = await call('/watch/' + watchId + '/tracks');
  assert.equal(watchPage.tracks[0].name, 'First watch track');
  assert.equal(watchPage.tracks[0].ts, start);
  assert.equal((await call('/watch/' + watchId + '/tracks?offset=' + watchPage.nextOffset)).tracks[0].name, 'Next watch track');
  await call('/watch/' + 'N'.repeat(22) + '/tracks', 'GET', null, 404);

  const playlistCalls = id => requests.filter(([method, host, path]) => method === 'GET' && path === '/v1/playlists/' + id).length;
  await call('/settings','POST',{primaryCheckMin:5,watchCheckMin:3});
  await db.prepare('UPDATE watch SET next_check=0').run();
  await tick();
  const initialPrimary = playlistCalls(pid), initialWatch = playlistCalls(watchId);
  await tick();
  await tick();
  assert.equal(playlistCalls(pid), initialPrimary);
  assert.equal(playlistCalls(watchId), initialWatch);
  await tick();
  assert.equal(playlistCalls(pid), initialPrimary);
  assert.equal(playlistCalls(watchId), initialWatch + 1);
  assert.equal((await call('/state')).watch[0].coverUrl, watchCover);
  await tick();
  await tick();
  assert.equal(playlistCalls(pid), initialPrimary + 1);
  await call('/watch/' + watchId + '/interval','POST',{minutes:5});
  await db.prepare('UPDATE watch SET next_check=0').run();
  await tick();
  const afterOverride = playlistCalls(watchId);
  await call('/settings','POST',{watchCheckMin:1});
  for (let i=0; i<4; i++) await tick();
  assert.equal(playlistCalls(watchId), afterOverride);
  await tick();
  assert.equal(playlistCalls(watchId), afterOverride + 1);
  assert.equal((await call('/state')).watch.find(w=>w.id===watchId).check_min,5);
  await call('/watch/' + watchId + '/interval','POST',{minutes:null});
  assert.equal((await call('/state')).watch.find(w=>w.id===watchId).check_min,null);
  await call('/settings','POST',{primaryCheckMin:1,watchCheckMin:2});
  await call('/settings','POST',{primaryCheckMin:0},400);

  const searches = () => requests.filter(([, , path])=>path==='/v1/search').length;
  const lookup = (phrase, cacheOnly = false, status = 200, discover = false, artistHints) =>
    call('/search/phrase','POST',{phrase,cacheOnly,discover,artistHints},status);
  const beforeSearch = searches();
  assert.equal(await lookup('not looked up', true), null);
  assert.equal(searches(), beforeSearch);
  const miss = await lookup('See You Tonight');
  assert.deepEqual(miss.exact, []);
  assert.equal(miss.suggestions[0].name, 'See You Tonight Again');
  assert.equal(miss.searched, true);
  assert.equal(searches(), beforeSearch + 1);
  assert.equal((await lookup('see you tonight')).searched, false);
  assert.equal(searches(), beforeSearch + 1);
  const wait = await lookup('blue sky at night', false, 429);
  assert(wait.searchWaitMs > 0 && wait.searchWaitMs <= 5_000);
  assert.equal(searches(), beforeSearch + 1);
  await db.prepare('UPDATE spotify_search_requests SET at=?').bind(Date.now() - 5_000).run();
  assert.equal((await lookup('blue sky at night')).exact[0].name, 'Blue Sky at Night');
  assert.equal((await lookup('Blue Sky at Night', true)).searched, false);
  const selection = {type:'add',id:id(),test:true,pid,
    tracks:[{uri:uri('C'),name:'See You'}, {uri:uri('B'),name:'Tonight'}],
    reading:[{phrase:'see you',kind:'exact'}, {phrase:'tonight',kind:'exact'}]};
  await call('/queue','POST',selection,201);
  await call('/queue','POST',selection,201);
  const learned = await call('/state');
  assert.equal(learned.learn['see you'].n,1);
  assert.deepEqual(learned.phraseSplits['see you tonight'], [
    {phrase:'see you',dropped:false}, {phrase:'tonight',dropped:false},
  ]);
  await call('/queue/' + selection.id + '/cancel','POST');
  await db.prepare('DELETE FROM spotify_search_requests').run();
  assert.equal((await lookup('provider busy', false, 429)).searchWaitMs,undefined);
  assert.equal(await lookup('provider busy', true), null);
  await db.prepare("DELETE FROM kv WHERE k='spotifyRetryAt'").run();
  await db.prepare('DELETE FROM spotify_search_requests').run();
  const startBurst = searches();
  await call('/search','POST',{phrase:'manual search'});
  assert((await call('/search','POST',{phrase:'too soon'},429)).searchWaitMs > 0);
  assert.equal(searches(),startBurst+1);
  assert.equal((await lookup('see you tonight')).searched,false);
  assert.equal(searches(),startBurst+1);

  const resetSearchGap = () => db.prepare('UPDATE spotify_search_requests SET at=0').run();
  const reckonStart = titleLookups.length;
  assert((await lookup('reckon', false, 429)).searchWaitMs > 0);
  await resetSearchGap();
  assert.deepEqual((await lookup('reckon')).exact, []);
  // A cached title-only miss requests artist hints without repeating the Spotify search.
  assert.equal((await lookup('Reckon', false, 200, true)).needArtists, true);
  assert.equal((await lookup('Reckon', true, 200, true)).needArtists, false);
  assert.equal(titleLookups.length, reckonStart + 1);
  const artists = [null, 'Unavailable Artist', 'Unavailable Artist', 'Adam Craig', 'Another Artist'];
  assert((await lookup('Reckon', false, 429, true, artists)).searchWaitMs > 0);
  await resetSearchGap();
  assert((await lookup('Reckon', false, 429, true, artists)).searchWaitMs > 0);
  await resetSearchGap();
  const discovered = await lookup('Reckon', false, 200, true, artists);
  assert.deepEqual(discovered.exact.map(({ name, artist }) => [name, artist]), [['Reckon','Adam Craig']]);
  assert.equal(discovered.needArtists, false);
  const cached = await lookup('reckon', false, 200, true);
  assert.equal(cached.searched, false);
  assert.equal(cached.needArtists, false);
  const lookupCount = searches();
  const saved = await call('/search/saved','POST',{phrases:['Reckon','reckon','See You Tonight','not looked up']});
  assert.deepEqual(Object.keys(saved).sort(),['reckon','see you tonight']);
  assert.equal(saved.reckon.exact[0].name,'Reckon');
  assert.equal(saved['see you tonight'].suggestions[0].name,'See You Tonight Again');
  assert.equal(searches(),lookupCount);
  assert.deepEqual(titleLookups.slice(reckonStart), [
    'track:"reckon"', 'track:"reckon" artist:"unavailable artist"', 'track:"reckon" artist:"adam craig"',
  ]);

  const plain = (body, status = 200) => call('/search/phrase','POST',{phrase:'Plain Fixture',...body},status);
  await resetSearchGap();
  assert.equal((await plain({})).exact[0].name,'Plain Fixture?');
  const missingPlain = await plain({plainTitle:true,discover:true});
  assert.equal(missingPlain.needArtists,true);
  assert.deepEqual(missingPlain.exact,[]);
  assert.equal(missingPlain.suggestions[0].name,'Plain Fixture?');
  await resetSearchGap();
  const literal = await plain({plainTitle:true,discover:true,artistHints:['Example Artist']});
  assert.equal(literal.exact[0].name,'Plain Fixture');
  const beforeReuse = searches();
  assert.equal((await plain({plainTitle:true,discover:true})).exact[0].name,'Plain Fixture');
  assert.equal((await plain({})).exact[0].name,'Plain Fixture?');
  const bothTitles = await call('/search/saved','POST',{phrases:['Plain Fixture']});
  assert.deepEqual(bothTitles['plain fixture'].exact.map(track => track.name),['Plain Fixture','Plain Fixture?']);
  assert.equal(searches(),beforeReuse);

  const focused = (phrase, options = {}) => call('/search/phrase','POST',{phrase,plainTitle:true,...options});
  await resetSearchGap();
  const focusedStart = titleLookups.length;
  const needsArtist = await focused('Focused Fixture');
  assert.equal(needsArtist.needArtists,true);
  assert.equal(needsArtist.queriesChecked,1);
  assert.deepEqual(titleLookups.slice(focusedStart),['track:"focused fixture"']);
  await resetSearchGap();
  const focusedHit = await focused('Focused Fixture',{artistHints:['Example Artist']});
  assert.equal(focusedHit.exact[0].name,'focused fixture');
  assert.equal(focusedHit.queriesChecked,1);
  assert.deepEqual(titleLookups.slice(focusedStart),['track:"focused fixture"','track:"focused fixture" artist:"example artist"']);
  assert.equal((await focused('Focused Fixture')).queriesChecked,0);

  await resetSearchGap();
  const direct = await focused('Blue Sky at Night');
  assert.equal(direct.exact[0].name,'Blue Sky at Night');
  assert.equal(direct.needArtists,false);

  await resetSearchGap();
  assert.equal((await focused('A Longer Fixture')).needArtists,true);
  await resetSearchGap();
  assert.equal((await focused('A Longer Fixture',{artistHints:['Example Artist']})).exact[0].name,'a longer fixture');

  await resetSearchGap();
  assert.equal((await focused('Unavailable Fixture')).needArtists,true);
  const unavailable = await focused('Unavailable Fixture',{artistHints:[],catalogUnavailable:true});
  assert.equal(unavailable.queriesChecked,0);
  assert.equal(unavailable.discoveryChecked,false);
  assert.equal((await focused('Unavailable Fixture')).needArtists,true);

  // Exercise the phone's draft matcher through the real Worker, with both music services mocked.
  const app = await readFile(join(root, '../index.html'), 'utf8');
  const matcher = app.slice(app.indexOf('const phraseMemory ='), app.indexOf('/* ---------- readability check'));
  const appleLookups = [];
  const matchDraft = runInNewContext(matcher + '\nmatch;', {
    ...shared, MAXLEN: shared.MAX_PHRASE_WORDS, markTracks: new Map(), syncQuestionTracks() {},
    state: { learn: {}, phraseSplits: {}, settings: {} }, $: () => ({}), AbortSignal, URL, URLSearchParams,
    async api(path, method, body) {
      await resetSearchGap();
      return call(path, method, body);
    },
    async fetch(url) {
      if (url.startsWith('./catalog/')) return json({});
      const query = new URL(url);
      assert.equal(query.origin, 'https://itunes.apple.com');
      const phrase = query.searchParams.get('term');
      assert.equal(titleLookups.at(-1), `track:"${phrase}"`);
      appleLookups.push(phrase);
      return json({ results: [
        { trackName: phrase + ' Extra Words', artistName: 'Wrong Artist' },
        { trackName: phrase, artistName: 'Example Artist' },
      ] });
    },
  });
  const draft = ['triala','trialb','trialc','triald','triale','trialf','trialg'];
  const draftStart = titleLookups.length;
  const draftMatches = await matchDraft(draft);
  assert.deepEqual(Array.from(draftMatches, segment => [segment.kind, segment.opts[0]?.name]),
    draft.map(word => ['exact',word]));
  assert.deepEqual(appleLookups, draft);
  assert.deepEqual(titleLookups.slice(draftStart), draft.flatMap(word =>
    [`track:"${word}"`, `track:"${word}" artist:"example artist"`]));
  await matchDraft(draft);
  assert.equal(appleLookups.length,draft.length);
  assert.equal(titleLookups.length,draftStart + 2 * draft.length);

  const ordinary = (await call('/state')).items.find(t=>t.name==='Protected song' && t.by===owner);
  const removeTrack = (item,test) => call('/queue','POST',
    {type:'del',id:id(),pid,test,trackKey:item.key,trackPos:item.pos},201);
  const testRemoval = await removeTrack(ordinary,true);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(testRemoval.id).run();
  await tick();
  assert.equal(mutations.length,0);
  assert.equal((await call('/state')).songs.some(t=>t.key===ordinary.key),false);
  assert((await call('/state')).items.find(t=>t.key===ordinary.key).hiddenInTest);
  await call('/test','DELETE');
  assert((await call('/state')).songs.some(t=>t.key===ordinary.key));
  await call('/settings','POST',{testMode:false},400);
  await auth('live');
  const live = await send(id(),false,'CB');
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(live.id).run();
  await tick();
  assert.equal(mutations.length,1);
  assert.deepEqual(mutations[0][1].uris,[uri('C')]);
  assert.equal((await call('/state')).queue.find(o=>o.id===live.id).pace.sent,1);
  playlist.push(track('E','Added afterward',Date.now(),friend));
  snapshot++;
  await tick();
  assert.equal(mutations.length,1);
  // The second track must be written by the alarm without another Worker tick or phone request.
  const alarmDeadline = Date.now() + 16_000;
  while (mutations.length < 2 && Date.now() < alarmDeadline) await new Promise(resolve => setTimeout(resolve,100));
  assert.deepEqual(mutations[1]?.[1].uris,[uri('B')]);
  const spacing = addTimes[1] - addTimes[0];
  assert(spacing >= 11_950 && spacing <= 16_000, 'Unexpected pause between songs: ' + spacing + 'ms');
  while (Date.now() < alarmDeadline && (await call('/state')).queue.find(o=>o.id===live.id).status !== 'done') {
    await new Promise(resolve => setTimeout(resolve,100));
  }
  assert.equal((await call('/state')).queue.find(o=>o.id===live.id).check,'checked');
  assert.deepEqual(playlist.slice(-3).map(t=>t.item.uri),[uri('C'),uri('B'),uri('E')]);
  const del = await call('/queue','POST',{ id:id(), type:'del', pid, key:message.key, test:false },201);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(del.id).run();
  await tick();
  assert.deepEqual(mutations.at(-1)[1].items,[{uri:uri('D')}]);
  assert.equal(playlist.filter(t=>t.item.uri===uri('A')).length,2);
  const archive = (await call('/state')).messages.find(m=>m.deleted);
  assert.equal(archive.check,'checked');
  assert.deepEqual(archive.kept,['Protected song']);
  assert.equal((await call('/state')).messages.filter(m => m.key === message.key).length, 1);
  assert.equal((await call('/state')).items.filter(t=>t.name==='Protected song' && !t.hiddenInTest).length,2);
  const toRemove = (await call('/state')).items.find(t=>t.name==='Yesterday’s message');
  const liveRemoval = await removeTrack(toRemove,false);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(liveRemoval.id).run();
  await tick();
  assert.deepEqual(mutations.at(-1)[1].items,[{uri:uri('R')}]);
  assert.equal((await call('/state')).queue.find(o=>o.id===liveRemoval.id).check,'checked');
  assert(!(await call('/state')).items.some(t=>t.key===toRemove.key));
  const repeated = (await call('/state')).items.find(t=>t.uri===uri('A'));
  const held = await removeTrack(repeated,false);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(held.id).run();
  const beforeHeld = mutations.length;
  await tick();
  assert.equal(mutations.length,beforeHeld);
  assert.match((await call('/state')).queue.find(o=>o.id===held.id).check,/All copies were kept/);
  await db.prepare("DELETE FROM kv WHERE k='nextSpotifyAddAt'").run();
  brokenWrite = true;
  const uncertain = await send(id(),false,'CB');
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(uncertain.id).run();
  await tick();
  const afterUncertain = mutations.length;
  await tick();
  assert.equal(mutations.length,afterUncertain);
  assert.equal((await call('/state')).queue.find(o=>o.id===uncertain.id).status,'failed');
  brokenWrite = false;
  await db.prepare("DELETE FROM kv WHERE k='nextSpotifyAddAt'").run();
  badVerify = true;
  const bad = await send(id(),false,'B');
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(bad.id).run();
  await tick();
  assert.match((await call('/state')).queue.find(o=>o.id===bad.id).check,/did not show the sent songs in order/);
  await call('/settings','POST',{testMode:true});
  const outsideChanges = mutations.length;
  const earlier = Date.now() - 60_000;
  const external = [
    track('U','Keep this',earlier,'external-friend'),
    track('V','In Weather',earlier + 1000,'external-friend'),
  ];
  playlist.push(...external, track('Y','Ordinary song',start - 26 * 3600_000));
  snapshot++;
  await tick();
  const externalMessage = (await call('/state')).messages.find(m => m.tracks[0].name === 'Keep this');
  assert.deepEqual(externalMessage.tracks.map(t => t.name), ['Keep this', 'In Weather']);
  playlist = playlist.filter(t => ![uri('U'),uri('Y')].includes(t.item.uri));
  snapshot++;
  await tick();
  let history = (await call('/state')).messages.filter(m => m.key === externalMessage.key);
  assert.equal(history.length,1);
  assert.equal(history[0].partiallyDeleted,true);
  assert.deepEqual(history[0].tracks.map(t => [t.name,t.removed]), [['Keep this',true],['In Weather',false]]);
  assert(!(await call('/state')).messages.some(m => m.tracks.some(t => t.uri === uri('Y'))));

  const simulated = await call('/queue','POST',{ id:id(), type:'del', pid, key:externalMessage.key, test:true },201);
  await db.prepare('UPDATE queue SET due=0 WHERE id=?').bind(simulated.id).run();
  await tick();
  history = (await call('/state')).messages.filter(m => m.key === externalMessage.key);
  assert.equal(history.length,1);
  assert.equal(history[0].deleted,true);
  assert.equal(history[0].test,true);
  await call('/test','DELETE');
  assert.equal((await call('/state')).messages.find(m => m.key === externalMessage.key).partiallyDeleted,true);

  playlist = playlist.filter(t => t.item.uri !== uri('V'));
  snapshot++;
  await tick();
  await tick();
  history = (await call('/state')).messages.filter(m => m.key === externalMessage.key);
  assert.equal(history.length,1);
  assert.equal(history[0].deleted,true);
  assert.deepEqual(history[0].tracks.map(t => t.name), ['Keep this', 'In Weather']);
  assert.equal(mutations.length,outsideChanges);
  await db.prepare("UPDATE kv SET v=json_set(v,'$.expires',0) WHERE k='tokens'").run();
  await tick();
  const tokens = () => db.prepare("SELECT v FROM kv WHERE k='tokens'").first('v').then(JSON.parse);
  assert.equal((await tokens()).refresh,'rotated');
  refreshFailure=true;
  await db.prepare("UPDATE kv SET v=json_set(v,'$.expires',0) WHERE k='tokens'").run();
  await tick();
  assert.equal(fcm.at(-1).tag,'spotify-sign-in');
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
  console.log('Worker integration passed: private setup, CORS, grouped push, queue, watched playlists, protected duplicates, saved deletions from Weather and Spotify, failed-write verification, no add replay, refresh rotation and expiry push.');
} catch (e) {
  console.error('Observed mock traffic', requests);
  throw e;
} finally {
  await mf.dispose();
  await rm(output, { recursive: true, force: true });
}
