# Weather Worker

The public GitHub Pages shell connects to a private single-user Worker. D1 holds one Spotify account, one Android push subscription, and the app data. Spotify authorization uses the existing PKCE client. Test mode starts on and the Worker checks it before every Spotify playlist write.

## Deploy on Cloudflare Free

Use Node.js 22 or newer and run these from `backend/`. Keep the current GitHub Pages version live until the Worker is ready.

```sh
npm ci
npx wrangler login
npx wrangler d1 create mixtape-messages
```

Use the new database ID in `wrangler.toml` in place of the all-zero placeholder. The database ID is configuration. Run the migration and deploy the Worker.

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
```

If prompted on first deploy, choose a `workers.dev` subdomain. Use the deployed HTTPS Worker URL in the phone app. Run the same deploy command for subsequent Worker releases after applying any new migrations.

Set these through `npx wrangler secret put NAME` or the Worker dashboard.

| Name | Value |
| --- | --- |
| `SPOTIFY_CLIENT_ID` | The existing public client ID in `HANDOVER.md` |
| `VAPID_SUBJECT` | A contact URI such as `mailto:your-address@example.com` |
| `VAPID_PUBLIC_KEY` | The public key from `npx web-push generate-vapid-keys --json` |
| `VAPID_PRIVATE_KEY` | The private key from the same pair |
| `SETUP_KEY_HASH` | The lowercase SHA-256 hex digest of a one-time setup key |
| `APP_KEY_HASH` | Optional SHA-256 hex digest of a replacement app key if the original is lost |

Use this Node command to generate the URL-safe key and submit its digest without printing the key.

```sh
mixtape_setup_key="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
printf '%s' "$mixtape_setup_key" | openssl dgst -sha256 -r | cut -d ' ' -f1 | npx wrangler secret put SETUP_KEY_HASH
```

Set `mixtape_worker_url` to the HTTPS URL printed by Wrangler. This one-time request returns your private app key. Save it in your password manager. Use the variable only in your private terminal. Leave token and response logging off for the setup request.

```sh
printf 'header = "Authorization: Bearer %s"\n' "$mixtape_setup_key" |
  curl --config - --fail-with-body --silent --show-error --request POST "$mixtape_worker_url/api/setup"
unset mixtape_setup_key
npx wrangler secret delete SETUP_KEY_HASH
```

The Worker generates a 32-byte app key and stores only its hash. If you lose it, generate another 32-byte key using the Node command, store its digest as `APP_KEY_HASH`, and link the device again with the new key. Keep the replacement hash set to override the old one. Keep private keys, Spotify tokens, and the app key out of Git and chat. The existing Spotify redirect URI stays `https://petegreer.github.io/playlist-messages/`.

After the Worker is reachable, release the PWA by merging the app changes to the GitHub Pages branch. Open the same installed PWA in Chrome, connect with the Worker URL and app key, then sign in with Spotify. The first connected browser imports its saved settings, learned picks, message classifications, archive, test sends, and watched playlists. It preserves the draft text. If the former app left actions queued locally, review those and queue any you still want in the new app.

Choose your playlist and enable alerts in Settings. The single push subscription moves to the most recently linked Chrome device when you turn alerts on there. The Spotify developer app still needs an eligible Premium owner and grants playlist item access according to Spotify’s Development Mode rules.

## Local checks

```sh
npm ci
npm test
```

The integration suite runs the bundled Worker and a temporary D1 database. It uses simulated Spotify and FCM responses and decrypts the Web Push payloads to check their contents.

Workers Free has a 10 ms CPU limit and 50 external subrequests per invocation. Playlist reads stage up to 400 items per scan and carry the snapshot and cursor into later checks if needed. The defaults are one minute for the shared playlist and two minutes for watched playlists. Change either in Settings → Playlist checks or set an individual interval in Watch other playlists. The minute schedule runs the action queue and verifies writes independently of the chosen check intervals. A SQLite-backed Durable Object wakes the Worker between the tracks of a live send. Queue progress lives in D1, so an interrupted write can be checked without repeating it. A Spotify rate limit can delay a check or execution, and a large playlist can take additional runs to verify. Review Cron Events and Errors in Cloudflare after deployment to verify CPU use. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)

## Search memory

New Spotify searches share a five-second gap across automatic matching and manual search. The composer counts down the seconds before it retries. Cached results and saved picks are available immediately. A Spotify rate limit still pauses new searches.

Weather also checks a locally indexed catalog of 84,706 tracks across 64,877 normalized titles. It loads small catalog files as needed and applies the same exact-title rules as Spotify search. The catalog is derived from the public dataset labelled BSD by its publisher. Track availability can change after the snapshot. Verified results from public Spotify pages extend the dictionary in `catalog/search-picks.json`. Exact matches take priority over substitutions. A substitution with different wording or a bracketed subtitle requires confirmation. Weather preserves question marks with an existing title or the track “?”. It searches for a plain title when the available tracks would add a question mark. The symbols 😅, 😏, and 👀 have song equivalents. Weather uses the track “:)” by The Japanese House for the typed smiley. [Spotify Tracks Dataset](https://huggingface.co/datasets/maharshipandya/spotify-tracks-dataset)

To rebuild from the source CSV, run `node scripts/build-catalog.mjs path/to/dataset.csv catalog/v1` from the repository root. Change the catalog version in the app and service worker when publishing a replacement snapshot.

Weather stores confirmed track choices and readable phrase splits in D1. A successful exact search is cached for 30 days and a search with no exact title is cached for seven days. Provider errors and rate-limit responses never become misses. The composer checks remembered choices and the local library, then reads saved searches for the draft in one request when possible. It searches Spotify for missing single words and recognized expressions. If a word still has no exact match, it tries one short phrase starting there. Each automatic pass makes at most six new Spotify search requests. Substitutions use known tracks. In Change, enter an optional artist to look for an exact title and artist directly in Spotify. Picking an exact result makes it available to the matcher next time. Searches honor Spotify's Retry-After response.

For up to three unfamiliar one- or two-word titles per draft, the phone looks up artists in the iTunes song catalog before calling Spotify. Change → Search Spotify can use the same lookup for short titles. The Worker checks up to two suggested artists and, if needed, one title-only query at the regular Spotify search pace. It verifies the exact title and caches the result. [iTunes Search API](https://performance-partners.apple.com/search-api)

## Section 5 acceptance on Pete’s Android phone

Complete the tests on the installed PWA. In Settings → Activity, confirm a recent background check and an active Spotify sign-in. The test alert button verifies basic push setup. Then use the real background events below.

| Test | What to do | Expected result |
| --- | --- | --- |
| Test mode | Leave Test mode on. Queue a test send and a test delete, including a delete of a live message. Check Activity and open the playlist in Spotify. | The test message and simulated deletion show as checked. Activity records zero Spotify writes. The Spotify playlist stays the same. |
| Closed app | After the Worker has checked the shared playlist, swipe Weather away from Android Recents. Ask your friend to add two tracks together to the shared playlist. Keep the app closed. | A Weather Update notification arrives in about 90 seconds. Tapping it opens the corresponding message, with both titles in order. |
| Stand-down | Select 5 minutes. Queue a send and swipe the app away. Repeat with a second send and tap Cancel before its due time. Start in test mode, then repeat in live mode on an approved playlist. | The first send starts at or shortly after its due time. Live sends add one song at a time, with a 12-second wait between songs. A Weather Update push opens the completed message, which shows ✓ Checked. The cancelled send stays cancelled and makes no change. |
| Delete and duplicate | In live mode on the approved playlist, create a message with one unique track and one track that appears elsewhere in the playlist. Delete the message and wait through stand-down. | The unique track disappears, the protected URI stays, and the deleted message remains marked Deleted and ✓ Checked. Its details list the kept song. |
| Individual track | Expand the shared playlist on Playlists or open a message in Messages. Tap the remove control beside one song, and review or cancel it in the stand-down queue. Repeat in test mode and then on the approved live playlist. | Weather checks the selected song after removal and keeps records of completed deletes. An individual duplicate is kept, and Activity explains why. |
| 24-hour rule | Select a playlist with tracks already over 24 hours old. Add a new track and check again after it reaches 24 hours of age. | The old tracks appear as ordinary playlist songs. The new message stays a message after 24 hours. |
| Watch | Add a public playlist that a collaborator can update, wait for its baseline check, swipe away the app, and have them add a song. | A Weather Update push indicates a playlist change. The in-app Weather Update notice and the push both open the playlist’s silent, scrollable Spotify card. Weather’s sortable track list is available when Spotify grants item access. |
| Spotify expiry | Use an isolated D1 deployment with a dedicated test session and push subscription. Set the stored token expiry in the past and replace that test session's refresh token with an invalid value in the D1 console. Wait for a scheduled check. | A single Weather Update push opens Settings. Reconnect Spotify and check that a later scheduled run succeeds. |
| Secrets and version | Review Git and Worker logs. Check Settings → App version and inspect the Cache Storage name. | No secrets or app key in Git or logs. Version is v6.11 and the shell cache is mixtape-v6.11. |

Only use live mode after you approve the playlist changes. Turn test mode back on when the live tests are finished.
