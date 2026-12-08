# Readable pages: evidence

Collected locally from a clean `git archive` of the branch (see `gates.txt` for the commit); nothing was shipped. The plan
is `docs/plans/readable-pages.md`. Scripts here are the runners; they need Playwright installed somewhere else, a local
Postgres, and `protostash.test` mapped to 127.0.0.1 by Chromium's `--host-resolver-rules` (a hostname other than
127.0.0.1).

| File | What it shows |
| - | - |
| `gates.txt` | `npm ci`, `npm run typecheck`, `npm test` (counts) and `npm run build` at the branch's HEAD |
| `curl-local.txt` | `curl-checks.sh` against `npm start` (no `AGENTCLOUD_APP_URL`): `/` with the words in the HTML, Markdown, robots, sitemap and llms 404, the real 404, sign-in redirects, `X-Robots-Tag: noindex, nofollow` on every response |
| `curl-docker.txt` | the same against the Docker image (`docker build --platform linux/amd64` from the archive), run as uid 1000 after `npm prune`, with `AGENTCLOUD_APP_URL=https://protostash.agent.cloud` (so the canonical names it) |
| `local-hydration.json`, `local-*.png` | `hydrate.mjs` on the production build: `/` and the 404 at 1280 and 390 hydrate the server's own `<h1>` node, no console error, no failed request, the page's own title; a member's `/` is the registry's SPA |
| `development-hydration.json` | the same on a whole `npm run build` with React's development build, which also warns on attribute mismatches |
| `negative-control-*.json` | the runner fails as it should: a client whose text differs (`text-mismatch`), a client that uses `createRoot` (`createroot`), and a missing stylesheet (every visit, the member's included) |
| `compare-signed-out-vs-origin-main.json`, `main-before-*.png` | the signed-out page vs. `origin/main`'s, built and served the same way: 0 differing pixels at 1280 and 390 |
| `production-*.png` | production's page today (https://protostash.agent.cloud, read only). It still runs the marketing landing that PR #4 removed, so it isn't like for like with this branch |
| `mirror-browser.jsonl` | `mirror.mjs` on `server/dev.ts` (a mirror), normally and under `REGISTRY_SUSPENDED=all`: the registry's name, Sign in and the guide link, no failed request; a wrong-name control exits 1 |
