// Development (agc up runs this through `npm run dev`): the same API, with the UI served by Vite on the same port.
// Saving a UI file updates the page in place; saving a server file restarts this process (node --watch-path=server).
// A mirror serves the SPA: no prerendered pages (the build makes those), but the same page gate, so a mirror answers the
// same statuses as production. Its robots.txt is app.ts's, as everywhere; its letter-case variants, a sitemap and
// llms.txt answer 404.
import { getRequestListener } from '@hono/node-server';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer as http, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createServer as vite } from 'vite';
import { apiNotFound, app, NOT_PAGES } from './app.ts';
import { pageGate, renderPageHtml } from './registry/pages.ts';
import { startRegistry } from './registry/startup.ts';
import { open, SUSPENDED } from './registry/suspend.ts';
import { access, DISCOVERY, normalize, reservedName, reservedPath } from './paths.ts';
import { pagePath } from '../web/src/routes.ts';
import { ROBOTS_HEADER } from './visibility.ts';
import { required } from './env.ts';
import { log } from './log.ts';

const { PORT } = required('PORT');
await startRegistry();
apiNotFound(app);
const server = http();
// The project's vite.config.ts, by name: its server.fs.deny keeps build/, web/dist and web/public's discovery files from
// Vite's /@fs/ and public-file handlers. With root: 'web' and no configFile, Vite would look for a config in web/.
const ui = await vite({ configFile: 'vite.config.ts', root: 'web', appType: 'custom', server: { middlewareMode: true, hmr: { server } }, logLevel: 'warn' });
const api = getRequestListener(app.fetch);

// A page of the UI, through the same gate as production: no page (404, with the SPA's not-found view, since a mirror has
// no prerendered pages), sign-in, the no-access page, or the plain signed-out page at / is decided before the page is sent.
// path: the raw path and query, as the browser sent it.
async function pageResponse(path: string, cookie: string | null): Promise<Response> {
  const gate = await pageGate(path, cookie);
  if (gate.response) return gate.response;
  // '/index.html', not the request's path: Vite decodes the URL it's given, and a malformed one (/missing%) would throw.
  const html = await ui.transformIndexHtml('/index.html', renderPageHtml(readFileSync('web/index.html', 'utf8'), gate.signedIn, gate.registry, gate.notFound));
  return new Response(html, { status: gate.notFound ? 404 : 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "frame-ancestors 'none'" } });
}
// Registered after every app.ts route, so the suspension middleware has already run (under "all", 423 first, as in
// production): a path the app's own routes don't answer (/auth/common, a module of an owner named "auth", or a refused
// file) is the gate's, as in production.
app.get('*', (c) => { const url = new URL(c.req.url); return pageResponse(url.pathname + url.search, c.req.header('cookie') ?? null); });

// Requests Vite never sees, judged on the normalized path (decoded, no trailing slash, any letter case), so no encoding
// reaches a file Vite would serve. They go through the app (suspension, then the 404 above):
//   - the build's bundle and intermediates (/build/…, /@fs/ into the repo's build/) and a local build's output (/dist/…,
//     /@fs/ into web/dist);
//   - the discovery files, at the root or under /public/ (Vite serves web/public there too), and a variant of /agents.md:
//     a mirror publishes no discovery.
const BUILD = resolve('build'), DIST = resolve('web/dist');
const real = (dir: string) => { try { return realpathSync(dir); } catch { return resolve(dir); } };
function noFile(url: string): boolean {
  let p = url.split(/[?#]/)[0] ?? '/';
  try { p = decodeURIComponent(p); } catch { return true; } // a malformed encoding is no file
  p = normalize(p);
  const lower = p.toLowerCase();
  if (/^\/(build|dist)(\/|$)/.test(lower)) return true;
  if (lower.startsWith('/@fs/')) {
    // Judged by the file Vite would open, its link resolved, as well as by the path asked for.
    const asked = resolve(p.slice('/@fs'.length));
    let target = asked;
    try { target = realpathSync(asked); } catch { /* no such file: the path asked for is all there is */ }
    const inside = (file: string) => [BUILD, DIST, real('build'), real('web/dist')].some((dir) => file.toLowerCase() === dir.toLowerCase() || file.toLowerCase().startsWith((dir + sep).toLowerCase()));
    if (inside(asked) || inside(target)) return true;
  }
  if (reservedPath(p)) return true;
  const pub = /^\/public\/([^/]+)$/.exec(p);
  return Boolean(pub && (DISCOVERY as readonly string[]).includes(reservedName(pub[1]!) ?? ''));
}

// What Vite would serve as a file for this path: from web/public (its public-file handler, at the root) and from web/
// (its root handler, e.g. /public/x). Neither handler applies server.fs.deny. Each name is tried decoded both ways
// (decodeURIComponent, and decodeURI, which keeps a %2F in the name as Vite's handlers do), so whichever file Vite opens
// is one we checked.
const WEB = resolve('web'), PUBLIC = resolve('web/public');
const decode = (pathname: string) => { try { return decodeURIComponent(pathname); } catch { return null; } };
function viteFiles(pathname: string): { root: string; file: string }[] {
  const names = new Set<string>();
  for (const d of [decodeURIComponent, decodeURI]) { try { names.add(d(pathname)); } catch { /* malformed: Vite can't open it either */ } }
  return [...names].flatMap((name) => [PUBLIC, WEB].map((root) => ({ root, file: resolve(root, `.${name}`) })))
    .filter(({ root, file }) => file.startsWith(root + sep) && existsSync(file));
}
// A link, or a file under one, web/public or web itself included: it could reach build/ or any file on the machine. Never
// served (Vite's build refuses links in web/public too: vite.config.ts). A file is plain when its real path is its own
// path under the real path of its root's parent.
const plainPath = (path: string) => join(real(dirname(path)), basename(path));
function linked(pathname: string): boolean {
  return viteFiles(pathname).some(({ root, file }) => {
    try { return realpathSync(root) !== plainPath(root) || realpathSync(file) !== join(plainPath(root), relative(root, file)); } catch { return true; }
  });
}
const publicFile = (pathname: string) => viteFiles(pathname).some(({ root }) => root === PUBLIC);

// What Vite may serve on a mirror, and nothing else (Codex plan review R6): it picks files in ways this server can't
// predict (directory fallbacks, two roots, its own decoding), so rather than refuse what it shouldn't serve, the mirror
// lets through only what it should, each judged by its real path as a regular file:
//   - the modules it serves the SPA from: its client and React's refresh runtime, its virtual modules (/@id/__x00__…),
//     files under the real web/src, and files in the real node_modules/.vite/deps or node_modules/vite/dist/client
//     (by /node_modules/.vite/… or /@fs/);
//   - a plain file in web/public, named exactly (no link, no directory). Under REGISTRY_SUSPENDED=all, only one
//     production would still serve (suspend.ts open()).
// Anything else goes to the app: the gate's 404, or the switch's 423.
const SRC = real('web/src');
// Resolved per request: on a cold mirror, Vite creates its cache folder after this server starts.
// The deps folder through the real node_modules, since the folder itself may not exist yet.
const depsDir = () => join(real('node_modules'), '.vite', 'deps');
const viteFiles_ = () => [depsDir(), real('node_modules/vite/dist/client')];
function regularUnder(file: string, dirs: string[]): boolean {
  try {
    const target = realpathSync(file);
    return dirs.some((dir) => target.startsWith(dir + sep)) && statSync(target).isFile();
  } catch {
    return false;
  }
}
// A dependency Vite's optimizer is still writing on a cold mirror (Codex plan review R9): no file yet, so nothing to read
// through a link. Its loader waits for the optimizer, so it's Vite's, if the name sits directly in the real deps folder.
function pendingDep(file: string): boolean {
  if (existsSync(file)) return false; // an existing file is judged by regularUnder()
  return dirname(file) === depsDir() || dirname(file) === resolve('node_modules/.vite/deps');
}
function viteModule(pathname: string, decoded: string): boolean {
  if (publicFile(pathname)) return false; // a public file at a module's path is a public file
  if (pathname === '/@vite/client' || pathname === '/@react-refresh' || pathname.startsWith('/@id/__x00__')) return true;
  if (decoded.startsWith('/src/')) return regularUnder(resolve(WEB, `.${decoded}`), [SRC]);
  if (decoded.startsWith('/node_modules/.vite/')) return regularUnder(resolve(`.${decoded}`), viteFiles_()) || pendingDep(resolve(`.${decoded}`));
  if (decoded.startsWith('/@fs/')) return regularUnder(resolve(decoded.slice('/@fs'.length)), viteFiles_()) || pendingDep(resolve(decoded.slice('/@fs'.length)));
  return false;
}
// A file deleted between the checks is simply no longer there (never an exception out of the request handler).
const plainPublicFile = (pathname: string) => !linked(pathname) && viteFiles(pathname).some(({ root, file }) => root === PUBLIC && statSync(file, { throwIfNoEntry: false })?.isFile() === true);
function viteMayServe(method: string, pathname: string, decoded: string): boolean {
  // Vite's handlers decode with decodeURI, which keeps %2F, %23, %3F and the like; we judged decodeURIComponent's name. A
  // path where the two disagree could name two different files, so none is served (Codex plan review R7).
  let viteName: string;
  try { viteName = decodeURI(pathname); } catch { return false; }
  if (viteName !== decoded) return false;
  if (viteModule(pathname, decoded)) return true;
  return plainPublicFile(pathname) && (SUSPENDED !== 'all' || open(method, pathname));
}

async function send(res: ServerResponse, r: Response) {
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}
// A failure answers 500 and is logged, never an unhandled rejection that would stop the mirror.
const page = (path: string, cookie: string | null, res: ServerResponse) => void pageResponse(path, cookie).then((r) => send(res, r)).catch((e: Error) => {
  log.error('page failed', { path: path.split('?')[0], error: e.message });
  if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Something went wrong.');
});

server.on('request', (req, res) => {
  try {
    route(req, res);
  } catch (e) {
    // A file system race or a bad path: answered and logged, never a crash of the mirror.
    log.error('request failed', { path: (req.url ?? '/').split('?')[0], error: (e as Error).message });
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Something went wrong.');
  }
});

function route(req: IncomingMessage, res: ServerResponse) {
  const path = req.url ?? '/';
  const pathname = path.split('?')[0]!;
  // No registry is indexed (visibility.ts): every response says so, Vite's files and the gate's included, as in production.
  res.setHeader('X-Robots-Tag', ROBOTS_HEADER);
  // The API, sign-in, agents over MCP (/mcp, its OAuth and metadata), the public /agents.md guide, the Buf registry API
  // and the admin-looking paths that are no page (app.ts answers them 404, as in production): the server.
  if (pathname === '/agents.md' || ['/api/', '/auth/', '/mcp', '/oauth/', '/.well-known/oauth-', '/buf.registry.', '/buf.alpha.registry.', '/oauth2/device/', '/gen/'].some((p) => path.startsWith(p))) return void api(req, res);
  if (NOT_PAGES.test(pathname)) return void api(req, res);
  // A page's path never reaches Vite, so no file in web/public can answer it before the gate (which applies suspension
  // itself). Judged raw and decoded: Vite decodes, so an encoded spelling (/%74okens) goes to the gate too, which answers
  // it as production does (no page: 404). First, so an owner named "build" keeps its module pages, as in production.
  if (access(pagePath(pathname)) === 'page') return page(path, req.headers.cookie ?? null, res);
  const decoded = decode(pathname);
  if (decoded === null) return void api(req, res); // a malformed escape that is no page's shape: the gate's 404
  if (access(pagePath(decoded)) === 'page') return page(path, req.headers.cookie ?? null, res);
  if (noFile(path) || !viteMayServe(req.method ?? 'GET', pathname, decoded)) return void api(req, res);
  // Anything else: a file Vite serves (the UI's modules, web/public), or else the gate's 404.
  ui.middlewares(req, res, () => page(path, req.headers.cookie ?? null, res));
}

server.listen(Number(PORT), '0.0.0.0', () => log.info('dev server listening', { port: Number(PORT) }));
// DEV-2: node --watch sends SIGTERM and starts the new process only once this one has ended, so end at once. Waiting on
// server.close() waits on any connection a browser holds open (a preconnected socket), and nothing answers for a minute
// or more, until agc restarts the app while the old process still holds the port: EADDRINUSE.
process.on('SIGTERM', () => process.exit(0));
