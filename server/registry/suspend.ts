// REGISTRY_SUSPENDED: how a hosting operator stops a registry whose subscription ended, by shipping the app with it set in
// agentcloud.toml's env. Read once, when the process starts. It's applied where access is already decided, not by route:
// buf's reads and an MCP tool call are both POSTs, so a method or path can't tell a read from a write.
//   unset or empty  normal
//   "read"          read-only. caller() (tokens.ts) refuses a registry token any call that needs write or admin scope;
//                   member() refuses the pages' API its changes; no device grant is made, and one approved earlier isn't redeemed
//                   (device.ts); and agents over MCP, with their OAuth, are refused outright (suspension() below), since
//                   a tool call can write. buf's reads, the Python and npm feeds, and the pages' GETs keep working.
//   "all"           suspension() below refuses every request but health, sign-in and the signed-out page, registry
//                   tokens included.
// Any other value stops the process, the way env.ts's required() does: a person set it, and the last line says what it takes.
import type { Context, MiddlewareHandler } from 'hono';

export type Suspension = 'read' | 'all' | null;

export function suspensionFrom(value: string | undefined): Suspension {
  const v = value?.trim() ?? '';
  if (!v) return null;
  if (v === 'read' || v === 'all') return v;
  throw new Error(`REGISTRY_SUSPENDED "${v}" isn't a setting: leave it unset or empty, or set "read" (read-only) or "all" (everything but sign-in refused)`);
}

export const SUSPENDED: Suspension = (() => {
  try {
    return suspensionFrom(process.env.REGISTRY_SUSPENDED);
  } catch (e) {
    process.stderr.write(`${JSON.stringify({ level: 'error', msg: (e as Error).message })}\n`);
    process.exit(1);
  }
})();

// What a refusal says, on every surface, so a CI log tells the registry's users what happened and that it's on purpose.
export const READ_ONLY = 'This registry is read-only: its operator has suspended changes. Reads and package downloads still work; pushes, new modules, new tokens and agent (MCP) access are refused.';
export const SUSPENDED_ALL = 'This registry is suspended by its operator: every request but sign-in is refused, registry tokens included.';

// Under "all", what stays reachable. Health, so agent.cloud keeps the app up; sign-in (any method: /auth/sign-out is a
// POST), since the operator's check is "everything but sign-in refused"; and the signed-out page: GET / (pageGate
// serves it signed out, pages.ts), the built UI's files it loads (web/dist: /assets/*, /icon.svg) and /agents.md; and
// /robots.txt, which under "all" says no to search, AI input and training (visibility.ts), so the page's opt-out reaches crawlers.
export function open(method: string, path: string) {
  if (path.startsWith('/auth/')) return true;
  if (method !== 'GET' && method !== 'HEAD') return false;
  return path === '/' || path === '/api/health' || path === '/agents.md' || path === '/robots.txt' || path === '/icon.svg' || path.startsWith('/assets/');
}

// Under "read", agents over MCP: /mcp (tool calls, and /mcp/agents/*, the connections API, whose badge then hides), the
// OAuth that mints and refreshes their tokens (/oauth/*, with the slash: /oauth2/device/* is buf registry login), and its
// metadata. Refused outright, so no tool can write and no connection outlives its ten-minute token. Not /mcp/manifest:
// the tool catalog agent.cloud reads with the app's own AGC_AUTH_TOKEN for a ship's receipt, which sets this switch.
const agents = (path: string) => path === '/mcp' || (path.startsWith('/mcp/') && path !== '/mcp/manifest') || path.startsWith('/oauth/') || path.startsWith('/.well-known/');

// A refusal in the shape each caller already reads. Never 401, which sends an agent back through OAuth and makes pip ask
// for a password; never 503, which npm and pip retry. buf's Connect API: failed_precondition (the registry isn't in a
// state that allows the call): the buf CLI prints it as "Failure: failed_precondition: <message>", where for
// unauthenticated ("run buf registry login") and unavailable it prints its own text instead (cmd/buf/buf.go wrapError, v1.64).
//
// Under "all", every refusal but buf's is 423 Locked, a status nothing else in the app answers. The runbook sets "all" by
// a ship, and a ship goes live only if every [[check.smoke]] in agentcloud.toml passes in its rehearsal (AGENTS.md:
// Checks); a smoke step can't know the mode, so each one that "all" refuses also accepts 423 (or buf's 412), and since
// only this switch answers those, a smoke still proves its rule while the registry runs normally. 423 is no 5xx or 429,
// so npm and pip don't retry it.
export const LOCKED = 423;
export function refusal(c: Context, message: string): Response {
  const path = c.req.path;
  const all = SUSPENDED === 'all';
  if (path.startsWith('/buf.registry.') || path.startsWith('/buf.alpha.registry.')) return c.json({ code: 'failed_precondition', message }, 412);
  if (path === '/mcp') return c.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }, all ? LOCKED : 403);
  if (path.startsWith('/oauth/') || path.startsWith('/oauth2/')) return c.json({ error: 'access_denied', error_description: message }, all ? LOCKED : 400);
  if (path.startsWith('/api/') || path.startsWith('/mcp/') || path.startsWith('/.well-known/')) {
    return c.json({ error: { code: all ? 'suspended' : 'read_only', message } }, all ? LOCKED : 403);
  }
  // Package managers (/gen/*) and pages: a plain status, and the message as text.
  return c.text(message, all ? LOCKED : 403);
}

// app.ts mounts it ahead of every route.
export const suspension: MiddlewareHandler = async (c, next) => {
  if (SUSPENDED === 'all' && !open(c.req.method, c.req.path)) return refusal(c, SUSPENDED_ALL);
  if (SUSPENDED === 'read' && agents(c.req.path)) return refusal(c, READ_ONLY);
  await next();
};

// The /gen admin routes (copy, parity, usage) answer caller()'s failures as JSON. A bad or missing token is 401; the
// read-only refusal of a good admin token is 403 with its own message, so a client doesn't take it for a bad credential
// and ask for another or retry.
export function tokenRefused(c: Context, e: unknown): Response {
  const message = (e as Error).message;
  if ((e as { code?: unknown }).code === 'failed_precondition') return c.json({ error: { code: 'read_only', message } }, 403);
  return c.json({ error: { code: 'unauthorized', message } }, 401);
}
