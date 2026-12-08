# Plan: readable public pages (starter v1.2.36 → v1.2.54's readable pages)

2 Dec 2026. Source: agent.cloud's note "Readable starter: notes for Twinhouse and Protostash". The starter's v1.2.53–v1.2.54 make
public pages real HTML and Markdown, so search engines and AI agents can read them without running JavaScript: per-page
tags, real 404s, and generated `robots.txt`, `sitemap.xml` and `llms.txt`. This app began from `typescript@v1.2.36`.

The same port was just made in the app that sells hosted copies of this registry. This plan
reuses its code where it fits and names where this app differs.

**The owner's decision, 2 Dec: no registry is indexed by search engines.** Every copy of this app, hosted or self-hosted,
is a private registry, so there's nothing in it for the public to find. So this port keeps the readable HTML and Markdown,
which help a signed-out visitor and the owner's own coding agents, and runs every deployment in the seller's "Off" mode:

- `X-Robots-Tag: noindex, nofollow` on every response;
- `robots.txt` lets crawlers in, so they can read the noindex, and says `search=no, ai-input=no, ai-train=no`;
- `sitemap.xml` and `llms.txt` answer 404;
- no `agent:instructions` tag (it would point at the 404 `llms.txt`).

There is no switch to turn indexing on, since no deployment needs one. So the starter's sitemap, `llms.txt`, robots
allow-list and `[discovery] ai_train` aren't ported.

## The note's table for protostash

- **Public pages to list:** the signed-out page (`/`) and the coding-agent guide (`/agents.md`). Its smoke checks already
  say both answer without sign-in. With nothing indexed, "listed" means: both answer signed out, readable without
  JavaScript. Neither goes in a sitemap.
- **Registry pages stay private.**
- **Files to port:** `web/src/pages.tsx`, `web/src/prerender.tsx`, `server/pages.ts`, `server/main.ts`,
  `web/src/main.tsx`, `vite.config.ts`, and the `build` script.

## What changes for a visitor

| Path | Today | After |
| - | - | - |
| `/`, signed out | `index.html` with an empty root; the client renders `SignedOut` from `data-registry` | The prerendered signed-out page: the registry's name, Sign in, and the guide link, in the HTML. It hydrates the same view. Its head has a description, canonical, `og:` tags and `agent:documentation`. Markdown is served on `Accept: text/markdown` or `?format=markdown`. Responses carry a `Link` alternate and `Vary: Accept` |
| `/`, signed-in member | the SPA with `data-auth="in"` | unchanged |
| `/`, signed in but not a member | the 403 "No access" page | unchanged |
| `/robots.txt` | 302 to sign-in, like any unknown path | Off's robots (above), the same body everywhere: Edge, Preview, a mirror and a suspended registry included (Codex R4 #2). `app.ts` answers it, so it needs no bundle |
| `/sitemap.xml`, `/llms.txt` | 302 to sign-in | 404, with the not-found page |
| `/agents.md` | the app's own route, per host | Unchanged in every mode. It's the app's own route, registered first, as the note's step 1 says. It gains `Cache-Control: no-store` |
| A registry page path: `/tokens`, `/device`, `/welcome`, `/agents…`, `/<owner>/<module>…` | signed out: 302 to sign-in; member: SPA; outsider: 403 | unchanged |
| A path that is no page's shape (`/nothing`, `/a/b/c/d`, an encoded spelling such as `/%74okens`) | signed out: 302 to sign-in; member: the SPA's "Not found" | **404 for everyone** with the prerendered not-found page. The page has a link home. This is decided by the path's shape alone, never by data, so it reveals nothing about which modules exist |
| Admin-looking paths | JSON 404 from `app.ts` (`NOT_PAGES`) | unchanged |
| Every response | no `X-Robots-Tag` | `X-Robots-Tag: noindex, nofollow` |
| Static files (`/assets/*`, `/icon.svg`) | `serveStatic` first, skipping only `/` and `*.html` | Served only where no page or reserved name can be. Only explicit regular files are served: never HTML, dotfiles, directories or symlinks (the seller's `staticEligible`) |

## Design

### 1. One path classifier, shared by the server and the client

- `route()` moves from `Shell.tsx` into `web/src/routes.ts`, which is plain TypeScript the server can import, as it
  imports `brand.ts`. `Shell.tsx` imports it from there, so the 404 the server answers and the "missing" page the client
  shows can never disagree.
- **The same input on both sides** (Codex R1 #2, R2 #2–3): `routes.ts` also exports `pagePath(raw)`, which only drops
  trailing slashes. The path is never decoded as a whole:
  - `pageGate()` applies it to the raw request path;
  - `main.tsx` and `Shell` apply it to `location.pathname`, which is raw too;
  - `route()` decodes each captured value once, where it's used. So the link to the literal label `release%2Fqa`
    (`/commits/release%252Fqa`) looks up `release%2Fqa`, not `release/qa`. A malformed escape in a label is shown as
    typed, where `origin/main` threw during render;
  - an encoded spelling of a page (`/%74okens`, `/%61gents/%63onsent`) is no page on either side: the server answers 404,
    and the client would show "missing". So no view can disagree with the server's, including `AgentsPage`, which reads
    the raw path itself.

  The sign-in redirect keeps the original raw path and query in `return_to`.
- **The links the UI builds encode each value once** (Codex R3 #5). `routes.ts` exports `commitHref(org, name, ref,
  file?)`, and `Browse.tsx` builds its label, Files-tab and file-tree links with it. On `origin/main` they put the raw label
  and file path in the URL, so a label holding `%` or `/` led to the wrong commit. A test round-trips labels and paths
  holding `%`, `/`, spaces and non-ASCII through `commitHref`, the browser's URL parsing and `route()`. A label that is
  exactly `.` or `..` is still normalized away by the browser, as on `origin/main` (Codex R5 #4, pre-existing). And for a
  label holding `/`, the commit page now opens, but its source-file request still fails: the raw-file endpoint
  (`registry/browse.ts`) slices the path by the decoded label's length. That's unchanged from `origin/main`, where the
  link didn't reach the page at all (Codex R6 #3, pre-existing, left for its own change).
- `server/paths.ts` (from the seller) gets this app's rules:
  - `access(path)`: `'page'` for `/`, `/tokens`, `/device`, `/welcome`, `/agents` and `/agents/*`, and every shape
    `route()` maps to a module (`/<owner>/<module>`, `…/history`, `…/install`, `…/commits/<ref>[/files/<path>]`).
    `'not-found'` for every other path, and always for an admin-looking path.
  - **Owners may be named `build`, `oauth2`, `auth` or `mcp`** (`tokens.ts` `OWNER`), so their module pages stay pages, as
    on `origin/main` (Codex R3 #4). `app.ts`'s routes answer their own paths first, so classification is by shape alone.
    A signed-in deep link to `/build/common` is tested.
  - `reservedName`/`reservedPath`: `robots.txt`, `sitemap.xml`, `llms.txt`, `agents.md`, in any letter case.
  - `staticEligible(path)`: the seller's rules, with this app's server prefixes refused for files only: `/api`, `/auth`,
    `/mcp`, `/oauth`, `/oauth2`, `/gen`, `/build`, `/.well-known/`, `/buf.registry.`, `/buf.alpha.registry.`. A page path
    is never eligible, so no file can shadow `/tokens` or a module page.
- **Module names hold no dot**, by the shape `route()` already uses (`[a-z0-9][a-z0-9_-]*`). So `/assets/index-x.js` isn't
  a module shape and stays a static file. A test checks every file `vite build` writes.

### 2. The gate decides before any page is served

`server/registry/pages.ts`'s `pageGate()` stays the single decision for pages. It gains one outcome: `not-found` for a
path `access()` calls not-found. That's checked **before** the session lookup, so a signed-out visitor gets a 404, not a
redirect. The order in `main.ts`:

1. Every `app.ts` route (registry API, `/gen`, `/oauth2/device`, `/api`, `/auth`, `/mcp`, `/agents.md`, the admin 404),
   as today. The suspension middleware still runs first.
2. A reserved name in a variant `app.ts` doesn't route (`/ROBOTS.TXT`, `/sitemap.xml`, `/llms.txt/`…): robots, or the
   404 page.
3. A static file, if `staticEligible`, for `GET` and `HEAD` only.
4. `pageGate()`:
   - **not-found**: the prerendered 404;
   - **redirect or 403**: as today;
   - **`/` signed out**: the prerendered signed-out page (HTML or Markdown), or the SPA shell in Edge and Preview;
   - **a page for a member**: the SPA, as today.

The `.html` and `/` exclusions in today's `main.ts` go, replaced by `staticEligible`.

### 3. The registry's name is a runtime value

- The signed-out `<h1>` is the owner in module paths (`theOrg()`, or `APP_NAME` when the database can't answer). That isn't
  known at build time.
- So the prerender renders `SignedOut` with the placeholder `PROTOSTASHREGISTRYNAMESLOT`. It's capital letters only,
  since Turndown escapes underscores, so a `__NAME__` slot wouldn't survive into the Markdown (Codex R2 #6). The build
  checks that it appears exactly once in the HTML and once in the Markdown.
- The server substitutes it per request: HTML-escaped in the HTML, Markdown-escaped in the Markdown. Every substitution uses
  a function replacer, so a `$` in a name is never read as a replacement pattern.
- `renderPageHtml()`'s stamp (`data-auth`, `data-registry`, the title) is applied to the prerendered HTML too.
- `SignedOut` takes `name` as a prop and reads no `document`. `main.tsx` passes `data-registry` (or `PRODUCT_NAME`). So
  the build and the browser render the same text.
- Tests run a hostile name (`<a $& "b">_*`) through both outputs.

### 4. Hydrating the view the server chose

- The prerender marks the root `data-prerendered data-page="signed-out|not-found"`, matching `<div id="root">` by id. The
  build fails unless `index.html` has exactly one `id` attribute whose value is `root` (any quoting or spacing, never
  `data-id`), and it is on an empty `div` (Codex R6 #2, R7 #2). Tests cover two empty roots, a nonempty root before an
  empty one (also as `id = "root"` and `id='root'`), and a `data-id="root"` with no real root.
- **The build checks the page as the browser reads it** (Codex R8 #1). A regex can't see entities or comments, so the
  prerender also parses the template and each stamped page with an HTML parser (domino, which Turndown already uses in
  Node, now an explicit dev dependency). It requires exactly one element whose id is `root`: in the template an empty
  `div`, and in each page the stamped one. Fixtures add `<div id="r&#111;ot">` beside a real root, and a root inside a
  comment. A mirror marks its 404 with the same id pattern (`ID_ROOT` in `server/readable.ts`), tested with three spellings.
- `main.tsx`:
  - **prerendered**: `hydrateRoot` with exactly that view.
  - **`data-page="not-found"` without the prerender** (a mirror): `createRoot` with the not-found view.
  - **otherwise**: today's routing (`RootHome`, `Shell`, `AgentsPage`, `App`).
- `RootHome` keeps its `/api/me` fallback for Vite with no server.
- **A prerendered page keeps its title:** `main.tsx` sets `document.title` only on a page that wasn't prerendered. The
  404's title is `Page not found · protostash`.
- The new `NotFound` view (`web/src/NotFound.tsx`) has the same top bar as `SignedOut`, "Page not found", and a link to
  `/`. It reads no browser state.

### 5. The bundle stays outside every served tree

- `npm run build` is:
  `vite build && vite build --ssr src/prerender.tsx --outDir ../build/.prerender && node build/.prerender/prerender.js`.
  This writes `build/pages.json` (the signed-out page and the 404, nothing else), then removes `build/.prerender`.
- `build/` goes in `.gitignore`.
- `main.ts` reads `build/pages.json` once, at start, and stops without it. The server never loads React. `react`,
  `react-dom`, `turndown` and `@types/turndown` stay dev dependencies. The Dockerfile's `npm prune --omit=dev` runs after
  the build, so the image keeps `build/pages.json` and drops the build-only packages.
- `vite.config.ts`:
  - **The SSR build copies no public files:** `copyPublicDir: !isSsrBuild`.
  - **No links in `web/public`** (Codex R3 #1, R4 #4). Vite's build copies `web/public` into `web/dist` following links, so
    a link would publish its target as an ordinary file. A build plugin fails the build on any link or special file there,
    `web/public` itself included. Tests place a link inside it, and make `web/public` a link to a `build/` holding
    `pages.json`; each build fails and copies nothing.
  - **Vite's deny list stays intact:** `server.fs.deny` keeps Vite's own defaults and adds this checkout's `build/**`,
    `web/dist/**` and the three discovery names under `web/public`. Each rule is anchored to the checkout's own real path,
    with glob characters escaped, never `**/build/**`: a checkout under a folder named `build` would otherwise refuse its
    own source (Codex R10 #1; a test runs a mirror at `…/build/protostash`). Vite doesn't export its defaults, so they're copied, and a test
    compares the copy with what `resolveConfig()` gives with no override.
- `dev.ts` loads that config explicitly (`configFile: 'vite.config.ts'`). With `root: 'web'` and no `configFile`, Vite looks
  in `web/` and loads none, so the deny list would never apply. A side effect: the mirror also gets the React plugin (Fast
  Refresh), which it didn't load before.

### 6. Mirrors (`dev.ts`)

- Mirrors keep serving the SPA, as the starter's dev path does. There's no prerender.
- **A page path never reaches Vite** (Codex R1 #1, R3 #2). A path `access()` calls a page, raw or decoded (Vite decodes),
  goes straight to `pageGate()`, and then to Vite's HTML transform. The gate judges the raw path, so an encoded spelling
  answers 404, as in production. So no file in `web/public` can answer `/tokens`, `/%74okens` or a module path. It's checked
  first, so an owner named `build` keeps its module pages.
- **These go through the Hono app, not Vite**, judged on the decoded, normalized path, so suspension and the 404 apply:
  - the reserved names, at the root or under `/public/`;
  - `/build/…`, `/dist/…`, and `/@fs/` into the repo's `build/` or `web/dist`;
  - a link (Codex R2 #1, R3 #2). Vite serves files from `web/public` at the root and from `web/` (so `/public/x` too), and
    neither handler applies `server.fs.deny`. `dev.ts` refuses a path whose file, under either root, has a real path
    other than its own.

  - **Links are judged as Vite opens them** (Codex R5 #1): each name is tried decoded both ways (`decodeURIComponent`, and
    `decodeURI`, which keeps a `%2F` in the name as Vite's handlers do), and a `web/public` or `web` that is itself a link
    makes every file under it count as linked. Tests cover a link named `a%2Fpages-link.json` and a `web/public` that is a
    link to `build/`, with bare-Vite positive controls.
  - **`/@fs/` is judged by its target too** (Codex R4 #3): the link resolved, as well as the path asked for, so
    `/@fs/<repo>/web/public/pages-link.json` is refused like `/build/pages.json`.

  So the suspension middleware runs first, as in production: under `all` they answer 423. Otherwise a fallback route that
  only `dev.ts` registers sends the request to the page gate, which answers 404 with the SPA's not-found view.
- **Any path the app's own routes don't answer is the gate's** (Codex R4 #6, pre-existing). That fallback is the same
  gate, so `/auth/common` and `/mcp/common` (modules of owners named `auth` or `mcp`) are a member's SPA on a mirror, as in
  production. On `origin/main`, a mirror answered them 404.
- **`X-Robots-Tag` on every mirror response** (Codex R4 #1): `dev.ts` sets it before dispatching, so Vite's files and the
  gate's answers carry it too.
- **A malformed URL can't break a page** (Codex R5 #2): Vite's HTML transform is given `/index.html`, never the request's
  path (it decodes it, and `/missing%` would throw), and a page that fails anyway answers 500 and is logged rather than
  stopping the mirror. Tested with `/missing%` and a member's malformed label.
- **A malformed escape in a label** (`/acme/common/commits/%E0%A4%A`) is judged by its raw shape first, so it goes to
  sign-in, as in production (Codex R4 #5).
- **Vite serves only what's on a list** (Codex R6 #1). Vite picks files in ways this server can't predict: directory
  fallbacks to an extensionless `index`, two roots, its own decoding. So rather than refuse what it shouldn't serve, the
  mirror lets through only what it should, each judged by its real path as a regular file:
  - the SPA's modules (below);
  - a plain file in `web/public`, named exactly: no link, no directory.

  Anything else goes to the app: the gate's 404, or the switch's 423. A test places a folder in `web/public` and one in
  `web/` that each hold an `index` linked to the bundle. A bare-Vite control shows Vite alone serves the `web/public` one.
  - **A path the two decoders read differently is never served** (Codex R7 #1). Vite's handlers decode with `decodeURI`,
    which keeps `%2F`, `%23` and the like; the list is judged on `decodeURIComponent`'s name. Where the two differ, they
    could name two files, so `dev.ts` refuses the path. A test places `web/src/x/y.ts` and a link `web/src/x%2Fy.ts` to the
    bundle; bare Vite serves the link at `/src/x%2Fy.ts`, and the mirror refuses it.
- **Suspension comes before Vite** (Codex R2 #1, R3 #3). Under `all`, `dev.ts` sends a request to the app (and so the 423)
  unless one of two things holds:
  - `open()` in `suspend.ts`, now exported, allows it, the same rule production uses;
  - it's exactly one of the modules Vite serves the SPA from:
    - `/@vite/client` and `/@react-refresh`;
    - Vite's virtual modules, `/@id/__x00__…`;
    - a regular file whose real path is under the real `web/src`;
    - `/node_modules/.vite/…` and `/@fs/` paths that resolve into the real `node_modules/.vite/deps` or
      `node_modules/vite/dist/client`.

    A `web/public` file at any of those paths never counts as one. A dependency the optimizer is still writing on a cold
    mirror has no file yet, so a name directly in the real deps folder passes to Vite, whose loader waits for it (Codex
    R9 #1). Six cold starts with the page loaded the moment the server answered all rendered, before and after this.

  - a plain file in `web/public` that `open()` allows (`/icon.svg`).

  So a `web/public` file answers 423 there, as in production, and the signed-out page still loads. A browser check on a
  mirror saw no failed request, under `all` and normally.
- `/agents.md` stays the guide.
- **Tests** start `dev.ts` for real, in all three suspension modes, with colliding fixtures in `web/public`, and assert each
  status exactly: `tokens`, `acme/common`, `robots.txt`, `llms.txt`, `src/collide.txt`, `@id/collide.txt`, and links to the
  bundle.

### 7. Who may be indexed: nobody, by one `visibility(c)`

`server/visibility.ts`, from the seller's, cut to three modes. The provider precedence is the starter's: `edge` if either
the runtime or the manifest says `edge`; otherwise the runtime value when it's `none`; otherwise the manifest's. The mode's
precedence is Edge, then Preview, then Off.

| Mode | Set by | robots.txt | sitemap, llms | `/` signed out | `X-Robots-Tag` |
| - | - | - | - | - | - |
| **Off** | every deployment | `User-agent: *`, `Content-Signal: search=no, ai-input=no, ai-train=no`, `Allow: /` (crawlable, so the noindex is read) | 404 | prerendered HTML and Markdown; `agent:documentation` only | `noindex, nofollow` on every response |
| **Edge** | `[auth] provider` or `AGC_AUTH_PROVIDER` = `edge` (this app can't run behind the edge, EDGE-16; kept so the rule matches the starter) | Off's | 404 | the SPA shell | `noindex, nofollow` |
| **Preview** | `AGC_PREVIEW_EXPIRES_AT`, or `X-Agc-Preview: private` | Off's | 404 | the SPA shell: no Markdown, `Link` or `Vary` | `noindex, nofollow` |

Edge and Preview differ from Off only in what `/` shows a signed-out visitor. robots.txt and the header are Off's in every
mode (Codex R4 #2), where the starter's say `Disallow: /`: a crawler kept out can't read the noindex.

- Every document answer (page HTML, Markdown, robots, the 404, and now `/agents.md`) is `Cache-Control: no-store`, as
  today's pages are (Codex R1 #5).
- `/agents.md` differs from the starter in Edge and Preview: it stays served, since it's the app's own route.
- **The guide is the app's own route** (`server/agents-md.ts`). The prerender never reads a root `agents.md`: on macOS that
  would open `AGENTS.md`, agent.cloud's guide for agents building this app.
- **Canonical URL:** canonical and `og:url` come from `AGENTCLOUD_APP_URL` when it's set, else from the request's origin,
  attribute-escaped. With noindex they only say which URL is the page's own.
- **APP-14:** the preview image tags appear only from the configured platform origin, with the starter's 30 s probe cache.
  The probe runs in the background, so a page never waits on it (the starter awaited it, up to 1 s, against the route's
  one-second budget): a page gets the last known answer, and none until the first probe lands (code review R3 #3).

### 8. `REGISTRY_SUSPENDED`

- **Under `all`**, the signed-out page still loads, and its robots opt-out still reaches crawlers (Codex R1 #4):
  - `open()` in `suspend.ts` gains `/robots.txt`;
  - `/`, `/assets/*`, `/icon.svg`, `/agents.md`, sign-in and health answer as before;
  - `/sitemap.xml`, `/llms.txt` and unknown paths answer 423, as everything else does.
- **Under `read`**, nothing here changes.

### 9. Scope cuts from v1.2.36 → v1.2.56

Only the readable-pages files the note listed are ported, plus `app.ts`'s `X-Robots-Tag` line (here on every response). Left out:

- the sitemap, `llms.txt`, the robots allow-list and `[discovery] ai_train`, by the owner's decision above;
- `mcp/identity.ts` (JWKS by target) and its `mcp-edge.test.ts` cases;
- `Agents.tsx`'s `prerendered` props, since `/agents` is a signed-in page here;
- `App.tsx`'s and `Notes.tsx`'s changes;
- the mirror pool warm-up (DATA-8);
- the AGENTS.md text.

So `[app] starter` stays `typescript@v1.2.36`, since a partial port can't claim v1.2.56. The README says where the
readable pages are and that no copy is indexed.

## Every environment

| Where | Server | Readable pages | Mode |
| - | - | - | - |
| Local `npm run build && npm start` | `main.ts` with `build/pages.json` | yes | Off |
| Local Docker image (`docker build --platform linux/amd64`) | `main.ts`, uid 1000 | yes | Off |
| Mirror (`agc up`) | `dev.ts` through Vite | no: the SPA; Off's robots; sitemap and llms 404; unknown shapes 404 | Off's robots and header |
| Rehearsal | `main.ts` | yes | Off |
| Production `protostash-registry` (tested at protostash.agent.cloud) | `main.ts` | yes | Off |
| Hosted copies, and a self-hoster's copy | `main.ts` | yes | Off |
| Private preview | `main.ts` | the SPA shell | Preview |
| `REGISTRY_SUSPENDED=read` | `main.ts` | yes | Off |
| `REGISTRY_SUSPENDED=all` | `main.ts` | `/` only; robots 200; sitemap and llms 423 | Off |

**The test path:**
- No ship. Production is the owner's to ship, and no mirror exists for this folder without a new sign-in (`agc status`:
  `app.unavailable`).
- So everything is proved locally:
  1. Run the unit and server tests.
  2. Run `npm run build`, then `npm start`, with the curl checks.
  3. Start the dev server (`npm run dev` with a local Postgres), and check the mirror rules in tests and in a browser.
  4. Build and run the Docker image, and repeat the curl checks against it.
  5. Run the Playwright hydration and screenshot checks under a hostname other than 127.0.0.1.

## What already exists and carries across

- **The gate's tests** (`landing.test.ts`, `admins.test.ts`, `suspend-all.test.ts`): every case passes. The only expected
  change is that a shape-less path answers 404 instead of 302.
- **`landing.test.ts`'s source-text checks** (`dataset.registry` in `SignedOut.tsx`, the `signedIn ? <Shell /> :
  <SignedOut />` line in `main.tsx`) are replaced by assertions on the real build's HTML. Source text can match while the
  page is broken.
- **The smoke flows** in `agentcloud.toml`: unchanged, and still passing in all three suspension modes. `smoke-modes.test.ts`
  now builds its own temp copy of the app, so it doesn't skip for want of a build.
- **One new smoke flow**, which must hold on a mirror, in a rehearsal and in every suspension mode:
  - `GET /no-such/page/here/at-all -> 404|423`
  - `GET /build/pages.json -> 404|423`
- **`web/public/`** holds only `icon.svg`. A test refuses discovery-named files there.
- **`.agentcloudignore`:** new, with `docs/`, so this plan and its evidence stay out of every ship.
- **`.dockerignore`:** new, with `node_modules/`, `web/dist/` and `build/`, so a local build context can't carry host
  output into the image.

## Everything that reads what changes

- **The gate:** `main.ts` and `dev.ts` call `pageGate()`. So do `landing.test.ts`, `admins.test.ts` and
  `suspend-all.test.ts`.
- **Shell's routes:** `Shell.tsx` uses `route()`, which moves to `routes.ts`. `Browse.tsx` builds commit links with
  `commitHref()`.
- **The suspension middleware:** `suspend.ts`'s `open()` names `/`, `/assets/`, `/icon.svg`, `/agents.md` and now
  `/robots.txt`. `dev.ts` uses it too.
- **The image:** the Dockerfile runs `npm run build`, then prunes dev dependencies.
- **agent.cloud's MCP release check:** its seven paths are `app.ts` routes, ahead of the gate.
- **The review's admin probe:** admin paths still get the JSON 404.
- **A cookie-less agent's `GET /`:** before, it got a near-empty SPA. Now it gets the prerendered page.

## Proof for each step

| Step | Proof |
| - | - |
| Classifier | Unit tests: every `route()` shape is a page; owner-named prefixes (`/build/common`, `/oauth2/common`) are pages; shape-less, encoded and admin paths are not-found; `/tokens`, a module path, `/`, `index.html`, dotfiles, HTML, reserved names and server prefixes aren't `staticEligible`. `commitHref` round-trips. Every file `vite build` writes but `index.html` is eligible, and every asset the served pages reference answers 200 (Codex R1 #7). |
| Serving order | Through the real `main.ts`, with fixture files in `web/dist` (`tokens`, `about.html`, `about.xhtml`, `example/index.html`, `.hidden.txt`, `Robots.TXT`, `llms.txt`, `acme/common`, `dashboard`, `gen/x.txt`, a symlink): none shadows a page, none is served, and a sibling `extra.txt` is served. `/index.html` answers 404. `HEAD` serves a static file; `OPTIONS` on one answers 404. Without `build/pages.json`, `main.ts` stops at start. |
| Prerender | A build in a temp copy writes `build/pages.json` with only the signed-out page and the 404. The raw HTML holds the `<h1>` placeholder, the Sign in link and `data-page` inside `<div id="root">`, and none of `AGENTS.md`'s text. A build with a second root fails, and so does one with a link in `web/public`. |
| Name substitution | A signed-out `GET /` in HTML and in Markdown holds the database owner; the hostile name is escaped in both. |
| Not indexed | Every deployment, a mirror and every suspension mode included: `/robots.txt` is Off's. Production (`main.ts`) also answers its letter-case and trailing-slash variants (`/ROBOTS.TXT`, `/robots.txt/`) with it; a mirror answers those 404, and under `all` they're refused like other paths (Codex R5 #3). Everywhere: sitemap and llms are 404 by every spelling, never a static file of that name; `X-Robots-Tag: noindex, nofollow` on the page, its Markdown, the 404, a redirect, a static file, sign-in, robots, the guide and health; no `agent:instructions`. Edge and Preview (both signals): Off's robots, the SPA shell at `/`, the guide still served. `REGISTRY_SUSPENDED=all`: `/robots.txt` is 200 with Off's body, in production and on a mirror; `/` is the page; sitemap and llms are 423. |
| Negotiation and canonical | `?format=markdown` wins; `text/markdown;q=0` declines it; both header orders; `*/*` isn't Markdown. Canonical and `og:url` come from `AGENTCLOUD_APP_URL`. The request-origin fallback is tested with a host holding `"` and `&`. |
| Signed in | A member's `/` is the SPA (`data-auth="in"`), with no prerender and no Markdown even with `Accept: text/markdown`. A member's `/build/common` is the SPA. An outsider's `/` is 403. |
| Mirror | `dev.ts` started for real in each suspension mode, with `build/pages.json` present and colliding fixtures in `web/public`. Each status is asserted exactly: page paths 302 (a malformed label included), encoded spellings 404, or 423 under `all`; `/robots.txt` 200 with Off's body in every mode; the build, other discovery names and links (both of Vite's views, and through `/@fs/`) 404, or 423 under `all`; `X-Robots-Tag` on the page, a redirect, the 404, Vite files and the guide; a member's `/build/common`, `/auth/common` and `/mcp/common` 200; an ordinary public file 200, or 423 under `all`; public files at module paths 423 under `all`; Vite's client, the entry and a dependency file 200 in every mode. Positive controls: a bare Vite server with the project config denies `/@fs/` into `build/` and `web/dist`, and serves them without the rule; and Vite alone serves a link in `web/public`, so `dev.ts`'s refusal is what stops it. |
| Vite defaults | `resolveConfig()` with no override equals the copied default deny list. |
| Smoke | `smoke-modes.test.ts` passes in all three modes with the new flow, against a fresh build. |
| Hydration | Playwright, under `http://protostash.test:<port>` mapped by `--host-resolver-rules`, against `main.ts` with `AGENTCLOUD_MIRROR=1`. On `/` signed out and on the 404, it holds every `/assets/*.js` request until it has a handle on the parsed server `<h1>`, and asserts that node has no React key yet. It then releases the bundle and waits until that very node carries React's fiber key (`__reactFiber$…`). It waits two more frames, so a recoverable error's client re-render would have replaced the node by then. It checks the handle is still in the document, so React reused the node. It fails on any response of 400 or more, and the title must stay the page's own. (The automated production test asserts 200 and the right type for every asset the pages reference.) It fails on any console error, uncaught error or failed request. A second run uses a whole `npm run build` with `NODE_ENV=development` in a scratch copy, so React's development build warns on attribute mismatches too (Codex R1 #3). Two negative controls must fail it (Codex R2 #4): a client whose text differs from the server's, and a client that uses `createRoot` instead of `hydrateRoot`. The runner and every run's report are committed with the evidence (Codex R3 #6). |
| Looks the same | Screenshots of `/` signed out at 1280 and 390: the branch's build vs. `origin/main`'s own signed-out page, built and served the same way, compared pixel by pixel. Production's page at https://protostash.agent.cloud is captured too, but it still runs the marketing landing that PR #4 removed, so it isn't like for like. The 404 and a member's `/` are captured alongside. |
| Docker | `docker build --platform linux/amd64` from a clean `git archive` of the branch. The image runs as built (uid 1000) against a Postgres container, after the prune. Then the curl checks: `/` holds the words; robots; sitemap and llms 404; `/build/pages.json` 404. |
| Whole suite | `npm ci`, `npm run typecheck`, `npm test` with a local Postgres. Every test passes, and none skips. Without Postgres, the database tests skip, as the existing ones do. |

**Detecting a miss later:**
- **A changed `index.html` root** fails the build.
- **A page renamed in `route()`** changes the server's classification with it, since there's one source.
- **A hydration error** shows only in a browser. So the Playwright step runs before the PR, and the PR says it isn't in CI.
- **The new smoke flow** catches an exposed bundle on every ship.
- **An indexed page** would show as a missing `X-Robots-Tag`, which the tests assert on every kind of response.

## How it goes live

1. Open a PR to summationai/protostash. The owner merges it.
2. The owner, or an agent they ask, ships `protostash-registry` from merged `main` with `agc ship`. Not this task.
   - That ship also carries PR #4, which production doesn't run yet (it still serves the old marketing landing). PR #4
     changed smoke flows, so if agent.cloud holds any of them, that ship needs a person's approval.
3. **After that ship**, run the curl checks against https://protostash.agent.cloud:
   - `X-Robots-Tag: noindex, nofollow` on `/`, and robots is Off's;
   - sitemap and llms answer 404;
   - the canonical in `/`'s head is the address people use. If agent.cloud's `AGENTCLOUD_APP_URL` is the `ac0.app` address
     rather than `protostash.agent.cloud`, the canonical names that (question 1).
4. **Hosted copies** get it whenever the seller moves them to a release of this code. They need no setting.

## Closing

**Decisions I made that you didn't ask for**
- **Shape-less paths answer 404 to everyone**, signed out or in, instead of redirecting a signed-out visitor to sign-in.
  - It's decided by the path's shape, never by data, so it reveals no module names.
  - Module-shaped paths (`/acme/common`) and `/tokens` still redirect, as the existing smoke steps expect.
  - An encoded spelling of a page (`/%74okens`) is a 404 too, where `origin/main` served the page.
  - A member who mistypes a URL sees a standalone not-found page without the registry's nav bar, instead of the Shell's
    "Not found".
- **`/agents.md` stays the app's own route in every mode**, including Edge and Preview, where the starter answers 404. the note's
  step 1 says the app's own routes win.
- **A suspended (`all`) registry opens `/robots.txt`**, so its no-index, no-training signal still reaches crawlers.
- **The UI's commit links now encode labels and file paths** (`commitHref`). On `origin/main`, a label holding `%` or `/`
  linked to the wrong commit.
- **A mirror's unmatched server paths go to the page gate**, so modules of owners named `auth`, `mcp` or `oauth` open on a
  mirror as in production. On `origin/main` a mirror answered them 404.
- **robots.txt is the same in Edge and Preview** as everywhere, where the starter says `Disallow: /` there.
- **Mirrors load the project's `vite.config.ts`** (for its deny list), so they now get the React plugin too.
- **The starter marker stays `typescript@v1.2.36`.** Identity, `Agents.tsx` and the AGENTS.md changes aren't ported here.
- **Mirrors keep the SPA.** Readable pages are proved only on a local build and the local Docker image, until a ship.
- **Markdown has no table handling**, since neither page has a table. A future page with one needs the seller's GFM step.

**Decisions the owner made (2 Dec)**
- **No registry is indexed**, hosted, self-hosted or production. Off is the only mode, with no switch to turn indexing on.
- **AI training stays off**, which Off's robots says.
- **This is its own PR.**

**Assumptions not yet checked**
- **`AGENTCLOUD_APP_URL` on production.** It may be the `ac0.app` address rather than `protostash.agent.cloud`, and it
  feeds canonical and `og:url`. Check: after the ship, `curl -s https://protostash.agent.cloud/ | grep canonical`.
- **agent.cloud's build runs the Dockerfile as checked in**, so the image keeps `build/` after the prune. Check: the local
  Docker build shows it. A rehearsal would confirm it on agent.cloud.
- **The ingress adds HSTS and compression.** HSTS is confirmed on production today (`strict-transport-security` on `/`).
  Check compression after the ship with `curl --compressed -sD -`.
- **Hosted copies serve this code through `main.ts`** like any agent.cloud app. Under the runner-pods direction, a copy may
  run as a container inside the seller app, and the seller's router decides what reaches it. Check with the seller's P5
  design. Nothing here needs a per-copy setting either way.

**Questions for you**
1. **If `AGENTCLOUD_APP_URL` isn't `https://protostash.agent.cloud`, should the canonical use a setting?** For example,
   `PUBLIC_URL` in `[service.web] env`. Recommended: decide after the ship's curl check. With nothing indexed, a canonical
   naming the `ac0.app` address does no harm, so this can wait.

## Review log

| Round | Reviewer | Found | Fixed |
| - | - | - | - |
| 1 | Codex gpt-6.2-sol (high) | 4 blocking, 3 non-blocking: <br>• on a mirror, Vite could answer a page path from `web/public` before the gate, and the mirror's 404s skipped the suspension check; <br>• the server classified decoded paths, the client raw ones; <br>• the hydration check could pass with hydration skipped, and a client-only dev build would mismatch the bundle; <br>• under `all`, the page loaded but robots (and its `ai-train=no`) answered 423; <br>• `/agents.md` had no `no-store`; <br>• the Docker context could carry host files; <br>• two contradictory proof rows | All 7: <br>• page paths skip Vite, and the mirror's 404s go through the app; <br>• one shared `pagePath()`; <br>• React's fiber key on the reused node, and a whole dev-mode build; <br>• `all` is Off, with robots open; <br>• `no-store` on the guide; <br>• a clean `git archive` context and a `.dockerignore`; <br>• the proof rows rewritten |
| 2 | Codex gpt-6.2-sol (high) | 4 blocking, 2 non-blocking: <br>• on a mirror, Vite still served `web/public` files before suspension, and its public-file handler skips the deny list; <br>• decoding the whole path, then each capture, turned the label `release%2Fqa` into `release/qa`; <br>• `AgentsPage` reread the raw path, so an encoded consent path showed Overview; <br>• the fiber key alone could be set by `createRoot`; <br>• conflicting robots statuses under `all`; <br>• the documented placeholder wouldn't survive Turndown | All 6: <br>• suspension before Vite with a list of Vite's own modules, and links in `web/public` refused; <br>• the raw path on both sides, each capture decoded once; <br>• the same rule makes encoded page spellings 404 everywhere; <br>• the bundle held until the server node is captured, two frames' wait, and a `createRoot` negative control; <br>• the three robots expectations spelled out; <br>• the placeholder documented |
| 3 | Codex gpt-6.2-sol (high) | 4 blocking, 2 non-blocking: <br>• Vite's build copies links in `web/public` as ordinary files; <br>• on a mirror, an encoded page spelling reached Vite's public-file handler, and links were checked under one of Vite's two roots; <br>• under `all`, Vite modules were exempted by URL prefix, so a public file at `/src/…` passed; <br>• owners named `build`, `oauth2`, `auth` or `mcp` lost their module pages; <br>• the UI's label links weren't encoded; <br>• the negative controls weren't in the evidence | All 6: <br>• the build fails on a link in `web/public`; <br>• pages judged raw and decoded before Vite, links checked under both roots; <br>• exact Vite modules, never a public file; <br>• server prefixes refused for files only, with a deep-link test; <br>• `commitHref()` with a round-trip test; <br>• the runner and both controls committed. <br>Also, the owner decided no registry is indexed: Off is the only mode. |
| 4 | Codex gpt-6.2-sol (high) | 4 blocking, 2 non-blocking: <br>• mirror responses missed `X-Robots-Tag`; <br>• Edge, Preview and mirrors gave a different robots.txt; <br>• `/@fs/` to a link in `web/public` reached the bundle; <br>• `web/public` itself as a link passed the build check; <br>• a malformed label went 404 on a mirror; <br>• modules of owners named `auth` or `mcp` 404 on a mirror (pre-existing) | All 6: <br>• the header set before dispatch; <br>• one robots body, answered by `app.ts`; <br>• `/@fs/` judged by its target; <br>• `web/public` checked with `lstat`; <br>• raw shape first; <br>• unmatched paths go to the gate |
| 5 | Codex gpt-6.2-sol (high) | 2 blocking, 2 non-blocking: <br>• a mirror served links through a `web/public` that is itself a link, or named with a literal `%2F`; <br>• a malformed URL made Vite's HTML transform throw (500, or a stopped mirror for a member); <br>• the robots variants overstated; <br>• the label round trip skipped the browser's URL parsing (`..` is pre-existing) | All 4: <br>• both decodings, and the roots' own links, checked, with bare-Vite controls; <br>• the transform gets `/index.html`, and a failed page answers 500; <br>• the robots guarantee split by where it holds; <br>• the round trip through `new URL`, and `..` noted |
| 6 | Codex gpt-6.2-sol (high) | 2 blocking, 1 non-blocking: <br>• Vite's directory fallback to a linked `index` passed the mirror's checks; <br>• a nonempty root before an empty one passed the build's root check; <br>• a `/` label's source-file request (pre-existing) | 2 fixed, 1 noted: <br>• the mirror lets Vite serve only listed modules and plain public files, with a bare-Vite control; <br>• exactly one `id="root"`, and it empty; <br>• the endpoint bug noted as pre-existing |
| 7 | Codex gpt-6.2-sol (high) | 2 blocking: <br>• the mirror's list judged `decodeURIComponent`'s name, Vite opens `decodeURI`'s, so `/src/x%2Fy.ts` could approve one file and serve a link; <br>• the root check missed `id = "root"` and accepted `data-id="root"` | Both: <br>• a path the two decoders read differently is refused, with a bare-Vite control; <br>• the `id` attribute matched however it's written, with five fixtures |
| 8 | Codex gpt-6.2-sol (high) | 1 blocking: <br>• an entity-encoded `id` passed the root check, and the mirror's 404 marker missed `id = "root"` | Fixed: <br>• the template and each stamped page parsed with an HTML parser; <br>• one shared id pattern, with fixtures |
| 9 | Codex gpt-6.2-sol (high) | 1 blocking: <br>• on a cold mirror, a dependency the optimizer hadn't written yet would get the app's 404 | Fixed: a name directly in the real deps folder passes to Vite before it exists. Not reproduced in six cold starts; the cold-start browser runs are the proof |
| 10 | Codex gpt-6.2-sol (high) | 1 blocking: <br>• `**/build/**` refused a whole checkout that sits under a folder named `build` | Fixed: the rules anchored to the checkout's real path, with a mirror test at `…/build/protostash` |
| 11 | Codex gpt-6.2-sol (high) | 0 blocking, 1 non-blocking: <br>• the deny-rule shape test read the checkout path from a percent-encoded URL, so it failed under a path with spaces (the runtime was right) | Fixed: the test checks the rules' shape whatever the path holds. Round 11 also ran a checkout under `build [team]`: source served, bundle and build output denied |

### Code review

| Round | Reviewer | Found | Fixed |
| - | - | - | - |
| 1 | Codex gpt-6.2-sol (high) | 2 blocking, 1 non-blocking: <br>• the tests ran Vite and the prerender directly, so a `build` script that stopped prerendering would still pass; <br>• the bundle-privacy check looked for `web/dist/.pages.json` only, not `pages.json` by any name; <br>• leftovers from the discovery generation (an unused env var, export and type, stale comments) | All 3: <br>• a test runs `npm run build` itself, and `smoke-modes.test.ts` builds with it; <br>• no file named like the bundle or its intermediates anywhere under `web/dist`, and `/pages.json` answers 404; <br>• the leftovers removed |
| 2 | Codex gpt-6.2-sol (high) | 1 blocking, 2 non-blocking: <br>• the bundle check matched file names, so a renamed copy (`assets/pages-a1b2c3.json`) would pass; <br>• the raw-file endpoint and `/` labels (pre-existing); <br>• two stale comments | 2 fixed, 1 left: <br>• `web/dist` scanned by content, with a renamed-copy negative control; <br>• the comments; <br>• the raw-file endpoint left for its own change (pre-existing) |
| 3 | Codex gpt-6.2-sol (high) | 3 blocking, 1 non-blocking: <br>• a public file deleted mid-request could throw out of the mirror's request handler; <br>• the mirror checks didn't follow the entry's React imports, and the browser runner never failed; <br>• the preview-image probe could hold `/` up to a second; <br>• stale mirror comments | All 4: <br>• `statSync` without throwing, and the handler wrapped (500, logged); <br>• the test follows every import of the entry in each mode, and the runner exits 1 on a missing heading or any failed request; <br>• the probe in the background, with unit tests; <br>• the comments |
| 4 | Codex gpt-6.2-sol (high) | 2 blocking, 1 non-blocking: <br>• the mirror runner accepted any heading; <br>• the hydration runner's member visit ignored failed assets; <br>• the README's list of what `all` still serves | All 3: <br>• the runner requires the registry's name and both links, with a wrong-name control; <br>• the member visit held to every response, request and console check, with a missing-stylesheet control; <br>• the README lists `open()` |
| 5 | Codex gpt-6.2-sol (high) | 2 blocking, 2 non-blocking: <br>• the Markdown and Edge/Preview robots checks didn't assert 200; <br>• the mirror test followed only the entry's direct imports; <br>• stale curl transcripts; <br>• the hydration reports not committed | All 4: <br>• 200 asserted on each; <br>• the whole import graph followed in each suspension mode; <br>• the evidence regenerated at the final HEAD, reports included |
| 6 | Codex gpt-6.2-sol (high) | 3 blocking, 1 non-blocking: <br>• the mirror test started from a hard-coded entry, not the page's own scripts; <br>• the asset test checked status, not type; <br>• `?format=markdown` wasn't tested against an explicit HTML preference; <br>• the plan overstated the hydration runner's asset check | All 4: <br>• the entry taken from the served page; <br>• CSS, JavaScript and SVG types asserted; <br>• that case added; <br>• the plan's wording |
| 7 | Codex gpt-6.2-sol (high) | 0 blocking, 2 non-blocking: <br>• the mirror test didn't follow the inline React Refresh bootstrap's import; <br>• a config comment named a test file that doesn't exist | Both: the inline imports followed too; the comment |
