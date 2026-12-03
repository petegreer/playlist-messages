# Mixtape Messages – handover

A phone web app (PWA) that turns a typed message into a sequence of Spotify songs whose titles spell it out, adds them to a shared collaborative playlist in order, and shows the playlist as a chat.

**Live:** https://petegreer.github.io/playlist-messages/ (GitHub Pages, deploys from `main`, root folder)
**Owner:** Pete (Android phone). Friend is a collaborator on Pete's playlist.

## Files
- `index.html` – the whole app: HTML, CSS and JS inline, no build step.
- `sw.js` – service worker: offline shell cache plus notification click handling.
- `manifest.webmanifest`, `icon-*.png` – install-to-home-screen metadata.

## Spotify setup
- Developer app "Mixtape Messages", in Development mode, owned by the Spotify account signed in as "Hamish P" (email pete@gill.kiwi, Premium).
- Client ID `ae3af6faba9c4c03a86098bc4deb85fa` (public, used for PKCE; there is no client secret in the app).
- Redirect URI: `https://petegreer.github.io/playlist-messages/` (must match exactly).
- Development-mode limits since February 2026: owner needs Premium, at most 5 users (add them under User Management), and playlist contents are readable only for playlists the user owns or collaborates on. Search returns at most 10 results per request. Refresh tokens last 180 days, then you sign in again.
- Endpoints used: `/me`, `/me/playlists`, `/playlists/{id}?fields=snapshot_id,name`, `/playlists/{id}/items` (falls back to `/tracks`), `/search?type=track`, POST `/playlists/{id}/items` (falls back to `/tracks`), `/users/{id}` (display name, optional).

## How it works
- **Auth:** Authorization Code with PKCE. Tokens are kept in localStorage (`tok`), and refreshed when there is 60 s or less left.
- **Inbox:** every 45 s it checks the playlist `snapshot_id`; when that changes it reloads the items. Consecutive songs from the same person added within 15 min are grouped into one message. "New" means songs from the other person added after `seen:<playlistId>`. Notifications go through `registration.showNotification` and only work while the app is open or in the background.
- **Matching:** greedy, longest phrase first (up to 6 words). It searches `track:"phrase"` and accepts a song only if its cleaned title equals the phrase exactly (lower-cased, punctuation and apostrophes removed, " - Remastered" style suffixes and bracketed parts stripped). For phrases of 1 to 3 words it also tries page 2. A single word with no exact match falls back to the closest result and is flagged. Results are cached in localStorage (`scache`, 14 days).
- **Test mode (default on):** read-only scopes, `api()` refuses non-GET calls, "sent" messages are stored locally in `testSent:<playlistId>` and shown as dashed bubbles. Settings → "Turn test mode off" switches to live and re-runs sign-in to get write scopes.
- **Composer controls:** Other version, Split, Join with next, Change (manual search), Remove. The draft is saved locally.
- **Closed-app alerts:** these are not done by the app. Use IFTTT: Spotify "New track added to a playlist" → Notifications.

## Added 4 Dec 2026
- **Messages vs ordinary songs:** a song is a message only if the app saw it while it was under 24 h old (`msgKeys:<pid>`). Anything older when first seen is an ordinary playlist song, listed collapsed. "Just a song, not a message" moves a recent group out (`songKeys:<pid>`).
- **Delete message:** queues a delete. Live: removes the URIs from the playlist (DELETE `/playlists/{id}/items`, body `{items:[{uri}]}`), but skips any URI that also appears elsewhere in the playlist, because Spotify removes every copy of a URI. The message is kept in the app as "Deleted" (`archive:<pid>`). Test mode: hides the songs locally (`testDel:<pid>`).
- **Stand-down:** adds and deletes go into a queue (`pending`) with a configurable wait (Settings, default 1 min). Each item shows Cancel and Do it now. The queue runs while the app is open, and anything overdue runs at next open.
- **Watch other playlists:** paste links in Settings. Every 2 min the app checks `snapshot_id` and the total; when they change it notifies "N new songs" (or "Updated" if the total isn't returned). In Development mode it can't read the contents of other people's playlists.
- **Learning:** song picks per phrase (`learn`, from sends and Change picks) are used first next time. Word swaps (`swaps`, editable, with defaults like u = you, 2 = to) are tried when no song has the exact title.

## Matching rules (updated 4 Dec 2026, from Pete's first real test)
The message must read correctly from the titles. The matcher tries, in order:
1. An exact title: your usual song (`learn`), then the built-in song library (`LIBRARY`, resolved by searching title and artist), then search (up to 4 pages for short phrases).
2. Short forms from the word-swaps list, which works in both directions (2 = to, u = you).
3. Rephrase ideas (`rephrase` list, e.g. happy = glad).
4. Leaving out small filler words (`DROPPABLE`).
5. A title containing the word plus extra words is never picked automatically; it is only offered as a suggestion under Change (since 4 Dec, after "see" became "See the Sky"). On first load, v3 clears old saved choices that had extra words, and the search cache (`rulesV`).
Otherwise the part is shown as "no song" (red).
- `readCheck()` compares the titles with the typed words. Red blocks sending; amber changes the button to "Send anyway".
- After an add, the app re-reads the playlist and checks the last N URIs match what was sent, in order. After a delete, it checks the songs are gone. The result shows as a ✓ or a problem toast. Failed checks are never retried automatically, so nothing gets added twice.
- Write has a playlist-style preview: the last 3 songs already there, then the new songs.

## Ideas not done
- Smarter segmentation (dynamic programming to minimise the number of songs, or prefer popular songs).
- Push notifications when the app is closed (would need a server plus Web Push).
- A setting for the grouping gap and polling interval.
