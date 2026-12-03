# Instructions for coding agents (Codex etc.)

Read in this order:
1. `HANDOVER.md`: what the app is and how it works today.
2. `BUILD_PLAN.md`: the next job, making it work with the app fully closed (Cloudflare Worker + D1 + Web Push).

Rules from the owner (Pete), which must be kept:
- Single-user personal app. Never make it multi-user or public.
- **Test mode is the default.** In test mode nothing may be written to Spotify, and this is enforced in code, not just the UI.
- The message must be readable from the song titles alone. Never auto-pick a title with extra words. Follow the matching order in BUILD_PLAN.md section 4.
- Adds and deletes go through the stand-down queue (cancellable), and each is verified afterwards. Never auto-retry an add.
- Deleted messages are removed from the playlist but kept in the app, marked Deleted.
- Songs over 24 h old when first seen are ordinary playlist songs, not messages.
- Don't commit secrets. Spotify uses PKCE with no client secret.
- Keep `index.html` working on GitHub Pages (`https://petegreer.github.io/playlist-messages/`), and bump `APP_VERSION` and the service worker cache name on every release.
- Test on a real Android phone with the app swiped away before calling the background work done.
