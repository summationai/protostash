// Production: the API (app.ts) and the built UI (web/dist) on one port. On SIGTERM it stops taking connections,
// finishes the requests in flight, and exits well inside the 30 seconds agent.cloud gives it.
import { serve } from '@hono/node-server';
import { readFileSync } from 'node:fs';
import { apiNotFound, app } from './app.ts';
import { pageGate, renderPageHtml } from './registry/pages.ts';
import { pool } from './db.ts';
import { required } from './env.ts';
import { log } from './log.ts';
import { reservedPath } from './paths.ts';
import { createReadable, loadBundle } from './readable.ts';
import { startRegistry } from './registry/startup.ts';
import { visibility } from './visibility.ts';

const { PORT } = required('PORT');
await startRegistry();
apiNotFound(app);
const index = readFileSync('web/dist/index.html', 'utf8');
// The prerendered signed-out page and the 404 (build/pages.json, written by npm run build outside every served tree).
const readable = createReadable(loadBundle('build/pages.json'), 'web/dist');

// Every other GET, after every app.ts route (the API, the registry, /gen, /agents.md, the admin 404), in this order:
//   1. a reserved name in a variant app.ts doesn't route (/ROBOTS.TXT, /sitemap.xml, /llms.txt/, /AGENTS.MD): robots.txt,
//      or the 404 (no registry is indexed, so there's no sitemap or llms.txt: server/visibility.ts);
//   2. a built file from web/dist, only where no page can be (server/paths.ts staticEligible: never HTML, a dotfile,
//      a directory or a page's path), so no file shadows a page and index.html never answers before the gate;
//   3. the page gate (registry/pages.ts): a path that is no page is the prerendered 404; a signed-out visit to a page goes
//      to sign-in, and an outsider gets 403; a signed-out / is the prerendered page (the SPA in Edge and Preview); a
//      member gets the SPA.
app.get('*', async (c) => {
  const reserved = reservedPath(c.req.path);
  if (reserved) return readable.discoveryFile(c, reserved) ?? readable.notFound(c);
  const file = await readable.staticFile(c);
  if (file) return file;
  const url = new URL(c.req.url);
  const gate = await pageGate(url.pathname + url.search, c.req.header('cookie') ?? null);
  if (gate.response) return gate.response;
  if (gate.notFound) return readable.notFound(c);
  if (!gate.signedIn && visibility(c) === 'off') {
    return readable.signedOut(c, gate.registry ?? '', (html) => renderPageHtml(html, false, gate.registry));
  }
  c.header('Cache-Control', 'no-store');
  return c.html(renderPageHtml(index, gate.signedIn, gate.registry));
});

const server = serve({ fetch: app.fetch, port: Number(PORT), hostname: '0.0.0.0' }, () => log.info('listening', { port: Number(PORT) }));

process.on('SIGTERM', () => {
  log.info('shutting down');
  setTimeout(() => process.exit(0), 20_000).unref(); // never outlive the platform's grace period
  server.close(async () => {
    await pool.end().catch(() => {});
    process.exit(0);
  });
  if ('closeIdleConnections' in server) (server as { closeIdleConnections: () => void }).closeIdleConnections();
});
