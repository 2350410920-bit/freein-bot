# Bot paths on the public host

These files move `/app`, `/bot`, `/codes`, `/api/app/*`, `/api/codes/*` and `/fonts/*` onto
https://freein-ai.pages.dev by proxying them to the worker. The page and its API then share one
origin, so the session cookie is first-party and no request is cross-site.

## Install (in the site repo, `2350410920-bit/freein`)

1. Copy `functions/_bot.js`, `functions/app.js`, `functions/bot.js`, `functions/codes.js`,
   `functions/api/app/[[path]].js`, `functions/api/codes/[[path]].js` and
   `functions/fonts/[[path]].js` into that repo's `functions/` directory.
2. Deploy with the repo's own script: `./deploy-site.sh` (it deploys `site/` plus `functions/`
   to freein-ai and freein, and verifies both hosts hold the same build).
3. Check, from outside:
   - `curl -sI https://freein-ai.pages.dev/app` → 200 text/html
   - `curl -s https://freein-ai.pages.dev/api/app/me` → `{"ok":true,...,"left":3}`
   - a fresh browser on /app sends 3 messages, gets asked for a code, enters one, gets in
   - `curl -sI https://freein-ai.pages.dev/sw.js` and `/manifest.webmanifest` still come from the
     site's own files (they are not proxied: the installed app needs them same-origin).

## What is deliberately not proxied

`/health`, `/status`, `/stats`, `/v1/*` and the rest of the site stay exactly as they are. Only
the paths above change hands.
