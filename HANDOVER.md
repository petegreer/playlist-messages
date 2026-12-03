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

## Ideas not done
- Smarter segmentation (dynamic programming to minimise the number of songs, or prefer popular songs).
- Push notifications when the app is closed (would need a server plus Web Push).
- A setting for the grouping gap and polling interval.
