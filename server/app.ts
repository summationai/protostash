// The app's routes: sign-in, the registry's pages API, health, and agents over MCP. Shared by the production server (main.ts) and
// the dev server (dev.ts), which add the UI around it.
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { renderAgentsMd } from './agents-md.ts';
import { signIn, session, type Env } from './auth.ts';
import { log } from './log.ts';
import { api, COOKIE_FREE, exclude, mcp } from './mcp/index.ts';
import { registryRoutes, tokenRoutes } from './registry/index.ts';
import { suspension } from './registry/suspend.ts';
import { ROBOTS_HEADER, ROBOTS_TXT } from './visibility.ts';
import { welcome } from './welcome.ts';

export const app = new Hono<Env>();

// Every response: no content sniffing; a page is never framed by another site.
app.use(async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  // WEB-2: no registry is indexed (server/visibility.ts), so every response says so, the sign-in and OAuth hand-offs
  // (redirects and refusals, with no head to carry a robots meta) included.
  c.header('X-Robots-Tag', ROBOTS_HEADER);
  if ((c.res.headers.get('content-type') ?? '').startsWith('text/html')) c.header('Content-Security-Policy', "frame-ancestors 'none'");
});

// REGISTRY_SUSPENDED (registry/suspend.ts): under "all", everything but health, sign-in and the signed-out page is refused
// here, before any route; under "read", agents over MCP and their OAuth are. Ahead of the registry API and the rules below,
// so a refusal answers the same whatever a request carries.
app.use(suspension);

// The Buf registry API (POST /buf.registry.*, /buf.alpha.registry.*): protobuf bodies, bearer tokens, no cookies, so it
// comes before the JSON-only and same-origin rules below, which guard cookie-carrying requests.
registryRoutes(app);

// Changes need a JSON body. Apps on agent.cloud share a site, so a neighbour's page could post a plain form here with
// this app's cookies; a JSON body would need a CORS preflight, which this app never grants. OAuth's token and revoke
// requests are forms by their standard, and read no cookie: only the code, verifier or token they carry count.
// DOC-7: on an admin-looking path, a change that carries no credentials at all is refused 401 first, so a smoke flow's
// first step (no body, no headers) gets the refusal agent.cloud's review counts as proof, not this 415.
const ADMIN = /^\/(api\/)?(admin|internal|debug|_debug|manage|dashboard)(\/|$)/i;
app.use(async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
  if (ADMIN.test(c.req.path) && !c.req.header('cookie') && !c.req.header('authorization') && !c.req.header('x-agc-user-email')) {
    return c.json({ error: { code: 'unauthorized', message: 'Sign in first.' } }, 401);
  }
  if (!['/oauth/token', '/oauth/revoke'].includes(c.req.path) && !(c.req.header('content-type') ?? '').startsWith('application/json')) {
    return c.json({ error: { code: 'json_required', message: 'Send a JSON body (Content-Type: application/json).' } }, 415);
  }
  await next();
});

// SEC-6: a change comes from this app's own pages. A browser says where a request came from (Origin, or Sec-Fetch-Site
// when it sends no Origin), and agent.cloud isn't a public suffix, so a sibling app's page is "same-site" and its
// requests carry this app's cookies. Anything from another origin is refused; a request with neither header (an agent,
// curl, a server) isn't a browser and passes on to the session check.
app.use(async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next();
  // An agent's own client may say where it runs (claude.ai does) on the paths that read no cookie (AMCP-2).
  if (COOKIE_FREE.includes(c.req.path)) return next();
  const origin = c.req.header('origin');
  const site = c.req.header('sec-fetch-site');
  let ours: boolean;
  if (origin) {
    try { ours = new URL(origin).host === c.req.header('host'); } catch { ours = false; } // "null" and garbage are not ours
  } else {
    ours = !site || site === 'same-origin' || site === 'none';
  }
  if (!ours) return c.json({ error: { code: 'cross_origin', message: 'Changes come from this app\u2019s own pages.' } }, 403);
  await next();
});

// Health answers as soon as the server can serve, without touching the database: agent.cloud asks every 2 seconds.
app.get('/api/health', (c) => c.json({ status: 'ok' }));
exclude('get', '/api/health', 'agent.cloud\u2019s health probe, not something a person does');

// robots.txt: no registry is indexed (visibility.ts). The same body in every mode and on a mirror; a letter-case variant
// is main.ts's.
app.get('/robots.txt', (c) => c.body(ROBOTS_TXT, 200, { 'content-type': 'text/plain; charset=UTF-8', 'cache-control': 'no-store' }));
exclude('get', '/robots.txt', 'the crawler policy, not something a person does');

// Public guide for coding agents: plain Markdown, no sign-in, distinct from the /agents UI page.
// Never cached, like every document the app answers, so no cache hands one mode's answer to another (visibility.ts).
app.get('/agents.md', (c) => c.text(renderAgentsMd(c.req.header('host')), 200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' }));

// The welcome page's facts (SPEC.md APP-8): public like the page, and goes when the welcome page does.
app.get('/api/welcome', async (c) => c.json(await welcome(process.env, c.req.header('x-agc-preview'))));
exclude('get', '/api/welcome', 'the starter\u2019s welcome page facts, which go with the welcome page');

// Only the API, sign-in and the agent pages look up the session: the UI's files never wait on the database.
for (const path of ['/api/*', '/auth/*', '/oauth/authorize', '/mcp/agents/*']) app.use(path, session);
signIn(app);
// SPEC.md AMCP-1 to AMCP-10: /mcp, its OAuth, and the /agents pages' API. Every route below that goes through api() is
// also a tool a person's own agent can call, as that person.
mcp(app);

const signedIn = (c: { get: (k: 'user') => Env['Variables']['user'] }) => {
  const user = c.get('user');
  if (!user) throw new HTTPException(401, { message: 'Sign in first.' });
  return user;
};

api(app, 'get', '/api/me', { summary: 'Who is signed in: their id, email and name.' }, (c) => c.json({ user: signedIn(c) }));

tokenRoutes(app);

// Only for agent.cloud's conformance suite: an error and a slow request, to prove logging and graceful shutdown.
exclude('get', '/api/debug/error', 'conformance only: a deliberate failure');
exclude('get', '/api/debug/slow', 'conformance only: a slow request');
if (process.env.AGENTCLOUD_CONFORMANCE === '1') {
  app.get('/api/debug/error', () => { throw new Error('a deliberate failure, for the conformance suite'); });
  app.get('/api/debug/slow', async (c) => {
    log.info('slow request started');
    await new Promise((r) => setTimeout(r, Math.min(Number(c.req.query('ms')) || 0, 10_000)));
    return c.json({ ok: true });
  });
}

// Any other /api path answers 404 in this app's error shape. The servers (main.ts, dev.ts) add it last, after every
// route, so the MCP tests can add their own before it (server/test/items.ts).
export const apiNotFound = (a: Hono<Env>) => a.all('/api/*', (c) => c.json({ error: { code: 'not_found', message: 'No such API route.' } }, 404));

// Any other path is a page of the UI (main.ts, dev.ts). PROC-2: except an admin-looking path (agent.cloud's review files
// admin-route-answers for one that answers 2xx), which is no page until the app adds one: a route above, or, for a UI page
// there, its name taken out of this list (and an admin guard on its API). Here, so production and mirrors answer alike.
export const NOT_PAGES = /^\/(admin|internal|debug|_debug|manage|dashboard)(\/|$)/i;
app.get('*', async (c, next) => {
  if (NOT_PAGES.test(c.req.path)) return c.json({ error: { code: 'not_found', message: 'No such page.' } }, 404);
  await next();
});

app.onError((e, c) => {
  // A refusal may name its own code in `cause` (member()'s read_only, REGISTRY_SUSPENDED=read); any other is 'http'.
  if (e instanceof HTTPException) return c.json({ error: { code: typeof e.cause === 'string' ? e.cause : 'http', message: e.message } }, e.status);
  log.error('request failed', { method: c.req.method, path: c.req.routePath, error: e.message, stack: e.stack });
  return c.json({ error: { code: 'internal', message: 'Something went wrong.' } }, 500);
});
