// The registry's page routes: plain TypeScript, so the server imports it too (server/paths.ts). The page gate answers 404
// for any path that is no page here, and the client shows the same pages, so the two can never disagree.
export type Route =
  | { page: 'modules' } | { page: 'tokens' } | { page: 'device' } | { page: 'missing' }
  | { page: 'module'; org: string; name: string; tab: 'files' | 'commits' | 'install'; ref: string | null; file: string | null };

// A module's own pages. Module and owner names hold no dot, so a built file (/assets/index-x.js) is never a module page.
const MODULE = /^\/([a-z][a-z0-9-]*)\/([a-z0-9][a-z0-9_-]*)(?:\/(history|install)|\/commits\/([^/]+)(?:\/files\/(.+))?)?$/;

// A request path as both sides route it: the raw path, as the browser's location.pathname holds it, without trailing
// slashes. Never decoded as a whole: route() decodes each captured value once, where it's used, so a commit label that
// holds an escape (a link to `release%2Fqa` is /commits/release%252Fqa) means the same label on both sides. The server's
// gate (server/registry/pages.ts) applies it to the raw request path, the client to location.pathname, so an encoded
// spelling of a page (/%74okens) is no page on either side.
export const pagePath = (raw: string): string => raw.replace(/\/+$/, '') || '/';

// The link to a module's commit (a label or a commit id), and to a file at it: each value encoded once, as route() decodes
// it once, so any label or file path round-trips (a label may hold "%" or "/").
export function commitHref(org: string, name: string, ref: string, file?: string): string {
  return `/${org}/${name}/commits/${encodeURIComponent(ref)}${file === undefined ? '' : `/files/${file.split('/').map(encodeURIComponent).join('/')}`}`;
}

// A malformed escape (a ref or file typed by hand) is shown as typed rather than throwing during render.
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };

export function route(path: string): Route {
  const p = path.replace(/\/+$/, '') || '/';
  if (p === '/') return { page: 'modules' };
  if (p === '/tokens') return { page: 'tokens' };
  if (p === '/device') return { page: 'device' };
  const m = p.match(MODULE);
  if (!m) return { page: 'missing' };
  return { page: 'module', org: m[1]!, name: m[2]!, tab: m[3] === 'history' ? 'commits' : m[3] === 'install' ? 'install' : 'files', ref: m[4] ? decode(m[4]) : null, file: m[5] ? decode(m[5]) : null };
}
