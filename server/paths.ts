// What a path is, with no I/O: shared by the page gate (registry/pages.ts), the static branch (readable.ts) and the
// mirror's dev server (dev.ts), so all of them classify a path alike.
import { getMimeType } from 'hono/utils/mime';
import { route } from '../web/src/routes.ts';

export type Access = 'page' | 'not-found';

// PROC-2: no page on an admin-looking path (agent.cloud's review counts any 2xx there). app.ts answers these 404 itself.
export const ADMIN = /^\/(admin|internal|debug|_debug|manage|dashboard)(\/|$)/i;

// A request path as the server routes it (Hono decodes it), without its trailing slashes.
export const normalize = (path: string) => path.replace(/\/+$/, '') || '/';

// Every page of the UI (web/src/main.tsx): the registry's pages (route(), the same function the Shell routes with), the
// starter's welcome page, and the person's controls for their agents. Anything else is no page: a real 404, decided by the
// path's shape alone, never by data, so it says nothing about which modules exist.
// A path is classified by its shape alone, as origin/main's UI routed it: an owner may be named "build", "oauth2" or "mcp"
// (tokens.ts OWNER), and /build/common is then that owner's module page. app.ts's routes come first, so a path one of
// them answers never gets here.
export function access(path: string): Access {
  const p = normalize(path);
  if (ADMIN.test(p)) return 'not-found';
  if (p === '/welcome' || p === '/agents' || p.startsWith('/agents/')) return 'page';
  return route(p).page === 'missing' ? 'not-found' : 'page';
}

// The discovery files and the agents guide: always the server's own answer, never a static file of that name, in any
// letter case (a checkout's file system may not tell case apart).
export const DISCOVERY = ['robots.txt', 'sitemap.xml', 'llms.txt'] as const;
export const GUIDE = 'agents.md';
export type Reserved = (typeof DISCOVERY)[number] | typeof GUIDE;
export function reservedName(segment: string): Reserved | null {
  const s = segment.toLowerCase();
  return (DISCOVERY as readonly string[]).includes(s) || s === GUIDE ? (s as Reserved) : null;
}

// A reserved name at the root: /robots.txt, /SITEMAP.XML, /llms.txt/ and so on.
export function reservedPath(path: string): Reserved | null {
  const p = normalize(path);
  return /^\/[^/]+$/.test(p) ? reservedName(p.slice(1)) : null;
}

// HTML is only ever the gate's answer: the static branch serves no file whose type is an HTML document, by Hono's own MIME
// map (.html, .htm, .xhtml), in any letter case.
export function isHtmlDocument(path: string): boolean {
  const type = (getMimeType(path.toLowerCase()) ?? '').split(';')[0]!.trim();
  return type === 'text/html' || type === 'application/xhtml+xml';
}


// The server's own path families (app.ts and the registry, and the build's folder): never a file, whatever web/dist holds.
const SERVER = /^\/(?:api|auth|mcp|oauth|oauth2|gen|build|\.well-known)(?:\/|$)|^\/buf\.(?:alpha\.)?registry\./i;

// May the static branch look this path up at all? Refused before any lookup:
//   - a page (the gate answers it), an admin-looking path, the server's own prefixes;
//   - any segment that starts with "." or names index.html, in any case, or holds a backslash, %, #, ? or a control
//     character (none can be requested as itself), or is a reserved name;
//   - an HTML document.
export function staticEligible(path: string): boolean {
  if (path === '/' || !path.startsWith('/')) return false;
  if (access(path) !== 'not-found' || ADMIN.test(path) || SERVER.test(path)) return false;
  const segments = path.slice(1).split('/');
  if (segments.some((s) => s === '' || s.startsWith('.') || s.toLowerCase() === 'index.html' || /[\\\0%#?\u0001-\u001f\u007f]/.test(s) || reservedName(s))) return false;
  return !isHtmlDocument(path);
}
