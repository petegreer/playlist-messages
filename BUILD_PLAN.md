# Build plan: make Mixtape Messages work with the app fully closed

**Owner:** Pete (single user, Android phone, Chrome). This is not a public app.
**Current state:** a client-only PWA on GitHub Pages (`index.html`, `sw.js`). It works only while the app is open or in the background. See `HANDOVER.md` for how it works today.
**Goal:** checking, notifying, stand-down sends and deletes, verification and watched-playlist alerts all keep working with the phone app fully closed. The phone app becomes a front end over a small always-on backend.

---

## 1. Architecture

```
Android phone (installed PWA on GitHub Pages)
   │  HTTPS + bearer key (PAT)
   ▼
Cloudflare Worker  (API + Cron Trigger every 1 min)
   ├─ D1 (SQLite): state, messages, archive, queue, learning, watch list
   ├─ Secrets: SPOTIFY_CLIENT_ID, VAPID keys, APP_KEY_HASH
   ├─ Spotify Web API (server-side token refresh)
   └─ Web Push → phone (works with the PWA closed)
```

Why Cloudflare Workers: free tier, cron triggers, D1 storage, no server to maintain. **Before building, confirm current free-tier limits** for cron triggers, requests and D1. An acceptable alternative is a $5/month VPS with Node and cron, if Workers limits block it.

Do not build a native Android app. Android background work is throttled to about 15-minute intervals or worse under Doze, which would make alerts late and stand-down timing unreliable. An optional TWA/APK wrapper can come later for the icon only, using the same backend.

## 2. Backend (Cloudflare Worker): `backend/`

### 2.1 Auth and secrets
- **Spotify:** keep PKCE. The phone runs the authorize step as it does today. Instead of keeping tokens locally, it POSTs `{code, code_verifier, redirect_uri}` to `POST /api/spotify/connect`. The Worker exchanges the code (client_id only, no secret, as PKCE allows), stores `refresh_token`, `access_token`, `expires_at` and `scope` in D1, and refreshes server-side. Spotify may rotate the refresh token on refresh, so always store the new one. The refresh token lasts 180 days (dashboard setting); when refresh fails, send a push saying "Sign in again".
- **App access:** single user. On first setup, the Worker generates a random 32-byte APP_KEY, shows it once, and stores only its SHA-256 hash. The phone keeps the key in localStorage and sends `Authorization: Bearer <APP_KEY>`. Reject everything else. Use constant-time compare.
- **CORS:** allow only `https://petegreer.github.io`.
- **Scopes:** in test mode the Worker must refuse every Spotify write, as the client does now. Use read-only scopes until "go live" re-authorises with the write scopes.

### 2.2 D1 schema (suggested)
```sql
CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT);                 -- settings: pid, friendName, testMode, standDownSec, swaps, rephrase, rulesV, tokens
CREATE TABLE items (pid TEXT, uri TEXT, added_at TEXT, added_by TEXT, name TEXT, artist TEXT, album TEXT, img TEXT, ms INT, explicit INT, pos INT,
                    PRIMARY KEY (pid, uri, added_at));            -- mirror of the shared playlist
CREATE TABLE msg_keys (pid TEXT, key TEXT PRIMARY KEY, kind TEXT); -- kind: 'msg' | 'song' (24 h rule and "just a song")
CREATE TABLE archive (id TEXT PRIMARY KEY, pid TEXT, json TEXT, deleted_at INT, test INT);   -- deleted messages kept for Pete
CREATE TABLE test_sent (id TEXT PRIMARY KEY, pid TEXT, at INT, json TEXT);                    -- test-mode sends
CREATE TABLE queue (id TEXT PRIMARY KEY, type TEXT, pid TEXT, due INT, json TEXT, status TEXT, err TEXT, check_result TEXT, created INT);
CREATE TABLE learn (phrase TEXT PRIMARY KEY, json TEXT, n INT, at INT);
CREATE TABLE watch (id TEXT PRIMARY KEY, name TEXT, owner TEXT, snap TEXT, total INT, fresh TEXT, changed_at INT);
CREATE TABLE push_subs (endpoint TEXT PRIMARY KEY, json TEXT, created INT);
CREATE TABLE search_cache (k TEXT PRIMARY KEY, json TEXT, t INT);
CREATE TABLE log (t INT, level TEXT, msg TEXT);                -- keep about 500 rows, shown in Settings → Activity
```

### 2.3 Cron job (every minute)
Use a D1 lease row to prevent overlap, so two runs never execute at once.
1. **Shared playlist:** GET `/playlists/{pid}?fields=snapshot_id,name`. If the snapshot changed, reload items with GET `/playlists/{pid}/items`, falling back to `/tracks` on 400/403/404, and update `items`.
   - Classify: any item seen while under 24 h old gets `msg_keys(kind='msg')` unless it is already `'song'`. Items older than 24 h when first seen are ordinary songs.
   - New songs from the friend: group them (same `added_by`, under 15 min apart) and send a push: title "<friend> sent a message", body = titles joined with " · ". Group within one run so one message gives one push.
2. **Queue:** for each row with `status='pending' AND due <= now`:
   - `add`: in test mode, insert into `test_sent`. Live: POST `/playlists/{pid}/items` in chunks of 100 (fallback `/tracks`). Then **verify**: reload items and check the last N URIs equal the sent URIs in order. Store `check_result`. **Never retry an add automatically**, because a retry could add songs twice. On failure, set status `failed` and push the error.
   - `del`: in test mode, mark the keys hidden. Live: DELETE `/playlists/{pid}/items` with `{items:[{uri}]}` (fallback `/tracks` with `{tracks:[{uri}]}`). **Skip any URI that also appears elsewhere in the playlist**, because Spotify removes every copy of a URI; record those as `kept`. Verify the songs are gone, write to `archive`, and push the result.
3. **Watched playlists:** about every 2 min, GET `/playlists/{id}?fields=snapshot_id,name,owner(display_name,id),tracks(total),items(total)`. If the snapshot changed and the total went up, push "<name>: N new songs". If the total is unavailable, push "<name> updated". Contents of other people's playlists can't be read in Spotify Development Mode.
4. **Token refresh** as needed. Handle 429 by honouring `Retry-After` and spreading calls.
5. Trim `log` and `search_cache`.

### 2.4 Web Push
- Generate VAPID keys (`npx web-push generate-vapid-keys`) and store them as Worker secrets.
- The Worker needs a Web Push implementation that runs on Workers (WebCrypto with aes128gcm encryption). Use a maintained Workers-compatible library, or implement RFC 8291/8292. **Test on Pete's phone with the app fully closed** (swiped away), not just backgrounded.
- On a 404/410 response from the push service, delete the subscription.

### 2.5 API (all require the bearer key)
```
POST /api/setup                 first run only: returns APP_KEY once
POST /api/spotify/connect       {code, code_verifier, redirect_uri}
GET  /api/state                 settings, me, playlists list, current items, messages (grouped), songs, archive, test_sent, queue, watch, learn summary, last check results
POST /api/settings              {pid?, friendName?, testMode?, standDownSec?, swaps?, rephrase?}
POST /api/queue                 {type:'add', uris, tracks, label}  |  {type:'del', key, tkeys, tracks, by, first, last, isTest, label}
POST /api/queue/:id/cancel      → status cancelled
POST /api/queue/:id/now         → due = now (the cron or an immediate run picks it up)
POST /api/messages/:key/song    "just a song, not a message"
POST /api/learn                 {phrase, track, kind}    DELETE /api/learn/:phrase
POST /api/watch {link}          DELETE /api/watch/:id    POST /api/watch/:id/seen
POST /api/search                {phrase} → proxies Spotify search with server-side cache (keeps the phone fast and lets the cache be shared)
POST /api/push/subscribe        {subscription}
GET  /api/log
```
The phone should still run the matcher locally, as `match()` does today, but call `/api/search` instead of Spotify directly. Alternatively, move `match()` into the Worker; either way, keep the same rules (section 4).

## 3. Phone app changes (`index.html`, `sw.js`)
- Replace direct Spotify calls and localStorage state with `/api/*`. Keep localStorage only for the APP_KEY, the draft text and UI conveniences.
- **First run:** a "Connect" screen to enter or paste the APP_KEY, then Spotify sign-in, then allow notifications (`PushManager.subscribe` with the VAPID public key, then POST `/api/push/subscribe`).
- In `sw.js`, add `push` and `notificationclick` handlers. Open the app on the relevant message, or the watched playlist.
- The pending strip reads from the server queue. Cancel and Do it now call the API. Countdowns come from the server `due`.
- Show the last check result on each sent or deleted message: ✓ checked, or the problem.
- Settings → Activity: last 50 log lines, last cron run time, Spotify sign-in expiry.
- Keep test mode as the default until Pete switches to live.
- One-off migration: upload the current localStorage data (`learn`, `swaps`, `rephrase`, `archive:*`, `testSent:*`, `msgKeys:*`, `songKeys:*`, `watch`, `standDown`, `friendName`, `pid`) to the backend on first connect.

## 4. Matching rules (must be kept exactly)
Pete's requirement: **the message must be readable from the song titles alone.**
1. Exact title (after normalising: lower case, apostrophes and punctuation removed, " - Remastered…" suffix and bracketed parts stripped). Look first in Pete's learned picks, then the song library (`LIBRARY`), then search: `track:"x"`, then `"x"`, then `x`, up to 5 pages for 1–2 word phrases. Longest phrase first (up to 6 words).
2. Readable short forms from the word-swaps list, in both directions (2 = to, u = you, 4 = for…).
3. Rephrase ideas (happy = glad, hi = hey…).
4. Leave out small filler words (a, an, the, is, am, are, was, so, just, very, really, that, of).
5. **Never auto-pick a title with extra words** (e.g. "see" → "See the Sky" is NOT acceptable). Offer these only as suggestions under Change. A final bracketed subtitle may be offered as a last resort when cleaner matches fail, with a Send anyway confirmation.
6. `readCheck()`: red (no song, or a changed message) blocks sending; amber (extra words that Pete chose himself) means "Send anyway"; info lines list short forms, rewordings and left-out words.
7. Learning: store picks per phrase, but never learn extra-word picks.

## 5. Deliverables and acceptance tests
- [ ] `backend/` Worker with `wrangler.toml`, D1 migrations, secrets documented in `backend/README.md`, and one-command deploy (`npx wrangler deploy`).
- [ ] Phone app updated, still served from GitHub Pages.
- [ ] **Closed-app test:** swipe the app away, have the friend add 2 songs, and confirm a push arrives within about 90 s with the right titles.
- [ ] **Stand-down test:** queue a send with a 5 min stand-down, close the app, and confirm it runs at about 5 min, is verified, and a push confirms. Test cancelling as well.
- [ ] **Delete test:** delete a message containing a song that also appears elsewhere in the playlist. That song must stay, the others go, and the message shows as Deleted in the app.
- [ ] **Test mode:** with test mode on, zero Spotify write calls (assert in code and in the logs).
- [ ] **24 h rule:** old songs never show as messages, and messages stay messages after 24 h.
- [ ] **Watch test:** add a public playlist and confirm a push when it changes.
- [ ] **Token expiry:** simulate a refresh failure and confirm a "Sign in again" push.
- [ ] No secrets in the repo. The APP_KEY is never logged.

## 6. Setup Pete has to do
- A Cloudflare account (free).
- Spotify developer app "Mixtape Messages" already exists (Client ID `ae3af6faba9c4c03a86098bc4deb85fa`, redirect `https://petegreer.github.io/playlist-messages/`). No change is needed unless the redirect URI changes.
- Install from Chrome on Android (Add to Home screen), sign in once, allow notifications.
- Turn off Chrome battery optimisation if pushes are delayed (Android Settings → Apps → Chrome → Battery → Unrestricted).
