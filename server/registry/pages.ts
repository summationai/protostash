// Every page of the UI is decided on the server, before any HTML is sent: someone not signed in sees a plain page at /
// (the registry's name, Sign in, and /agents.md), and on any other page goes straight to agent.cloud's sign-in (and back). Someone signed in who
// isn't in the organization gets a short page saying so. So no page ever renders empty and then jumps to sign-in.
// A path that is no page's shape (server/paths.ts, from the same route() the UI uses) is a 404 for everyone, before any
// session lookup: decided by the path alone, it says nothing about which modules exist.
// main.ts (production) and dev.ts (a mirror) both use it.
import { app } from '../app.ts';
import { access } from '../paths.ts';
import { ID_ROOT } from '../readable.ts';
import { pagePath } from '../../web/src/routes.ts';
import { PRODUCT_NAME } from '../../web/src/brand.ts';
import { LOCKED, SUSPENDED, SUSPENDED_ALL } from './suspend.ts';
import { APP_NAME } from '../mcp/app-name.ts';
import { theOrg } from './tokens.ts';

const NO_ACCESS = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>No access</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:15vh auto;padding:0 16px;color:#1a1917;background:#f7f5f0}
@media (prefers-color-scheme:dark){body{color:#edebe6;background:#121211}}a{color:inherit}</style></head><body>
<h1>No access to this registry</h1><p>You're signed in, but not as an owner or member of the organization that runs it. Ask an owner to add you, then reload.</p>
<p><a href="/auth/sign-in?return_to=/">Sign in as someone else</a></p></body></html>`;

export type GateResult = { response: Response } | { response: null; notFound: true; signedIn: false; registry?: undefined } | { response: null; notFound?: false; signedIn: boolean; registry?: string };

// The registry's name on the signed-out page: the owner in its module paths (theOrg(), REGISTRY_OWNER or the app's name),
// which every buf.yaml that uses it already names, so it tells a stranger nothing new. Nothing else about the registry is
// shown signed out. A database that can't answer falls back to the app's name: the public page must still load.
async function registryName(): Promise<string> {
  try { return (await theOrg()).name; } catch { return APP_NAME; }
}

// Stamps the server's auth decision, the product title and, signed out, the registry's name into index.html before
// sending it, so the client renders the signed-out page or the registry synchronously on first paint with no flash and
// no extra round-trip. Replacers are functions, so a `$` in a name is never read as a replacement pattern.
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
// notFound: the SPA's not-found view, marked on the root (a mirror has no prerendered 404; web/src/main.tsx renders it).
export function renderPageHtml(html: string, signedIn: boolean, registry?: string, notFound = false): string {
  const named = !signedIn && registry ? ` data-registry="${escapeHtml(registry)}"` : '';
  const marked = notFound ? html.replace(new RegExp(String.raw`<div\b([^>]*${ID_ROOT}[^>]*)>`, 'i'), (_, attrs: string) => `<div${attrs} data-page="not-found">`) : html;
  return marked
    .replace('<html lang="en">', () => `<html lang="en" data-auth="${signedIn ? 'in' : 'out'}"${named}>`)
    .replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(PRODUCT_NAME)}</title>`);
}

// response === null when index.html may be served (with signedIn indicating whether the visitor is an authorized
// member or a signed-out visitor on /); otherwise the response to send instead.
export async function pageGate(path: string, cookie: string | null): Promise<GateResult> {
  const pathname = path.split('?')[0] || '/';
  // REGISTRY_SUSPENDED=all: /api/me is refused, so / is the signed-out page without asking it, and any other page is
  // refused (in production app.ts already refused it; on a mirror Vite sits ahead of app.ts, so it's refused here).
  if (SUSPENDED === 'all') return pathname === '/' ? { response: null, signedIn: false, registry: await registryName() } : { response: new Response(SUSPENDED_ALL, { status: LOCKED, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } }) };
  // Both servers pass the raw path, judged as the client judges location.pathname (pagePath, web/src/routes.ts).
  if (access(pagePath(pathname)) === 'not-found') return { response: null, notFound: true, signedIn: false };
  const me = await app.request('/api/me', { headers: cookie ? { cookie } : {} });
  if (me.status === 401) {
    if (pathname === '/') return { response: null, signedIn: false, registry: await registryName() };
    return {
      response: new Response(null, {
        status: 302,
        headers: { location: `/auth/sign-in?return_to=${encodeURIComponent(path)}`, 'cache-control': 'no-store' },
      }),
    };
  }
  if (!me.ok) return { response: new Response('Something went wrong.', { status: 500 }) };
  const { user } = await me.json() as { user: { role?: string | null } };
  if (user.role !== 'owner' && user.role !== 'member') {
    return {
      response: new Response(NO_ACCESS, {
        status: 403,
        headers: { 'content-type': 'text/html; charset=utf-8', 'x-content-type-options': 'nosniff', 'content-security-policy': "frame-ancestors 'none'", 'cache-control': 'no-store' },
      }),
    };
  }
  return { response: null, signedIn: true };
}
