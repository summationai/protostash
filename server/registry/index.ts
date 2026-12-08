// The registry's routes: the Buf registry API (bearer tokens, no cookies) and, for signed-in people, the token page's API
// and the module list. Mounted before app.ts's JSON-only and same-origin rules: the registry API carries protobuf
// bodies and reads only the Authorization header, so a cross-site form can't act through it.
import type { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../auth.ts';
import { pool, tx } from '../db.ts';
import { api, exclude } from '../mcp/index.ts';
import { browseRoutes } from './browse.ts';
import { deviceApprovalRoutes, deviceFlowRoutes } from './device.ts';
import { member } from './member.ts';
import { sdkRoutes } from './sdk.ts';
import { usageRoutes } from './usage.ts';
import { parityRoutes } from './parity.ts';
import { listModules, registryApi } from './service.ts';
import { hashToken, newToken, theOrg } from './tokens.ts';

export function registryRoutes(app: Hono<Env>) {
  registryApi(app);
  deviceFlowRoutes(app);
  usageRoutes(app);
  parityRoutes(app);
  sdkRoutes(app);
}



const TokenIn = z.object({
  name: z.string().trim().min(1).max(100),
  scope: z.enum(['read', 'write', 'admin']),
  days: z.number().int().min(1).max(365).default(90),
  bot: z.boolean().default(false),
});

// The token page's API. Tokens are credentials, so they're not tools for people's agents.
export function tokenRoutes(app: Hono<Env>) {
  const orgId = async () => (await theOrg()).id;

  app.get('/api/tokens', async (c) => {
    const user = member(c);
    const owner = user.role === 'owner';
    const { rows } = await pool.query(
      `SELECT t.id, t.name, t.scope, t.user_id IS NULL AS bot, t.created_at, t.expires_at, t.last_used_at, t.revoked_at, u.email AS created_by
         FROM tokens t JOIN users u ON u.id = t.created_by
        WHERE t.org_id = $1 AND (t.user_id = $2 OR ($3 AND t.user_id IS NULL))
        ORDER BY t.created_at DESC LIMIT 200`, [await orgId(), user.id, owner]);
    return c.json({ tokens: rows, owner, org: (await theOrg()).name });
  });
  exclude('get', '/api/tokens', 'registry credentials: managed by the person on the token page, never by an agent');

  app.post('/api/tokens', async (c) => {
    const user = member(c);
    const parsed = TokenIn.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: parsed.error.issues[0]?.message ?? 'Invalid token request.' } }, 400);
    const { name, scope, days, bot } = parsed.data;
    if ((bot || scope === 'admin') && user.role !== 'owner') return c.json({ error: { code: 'forbidden', message: 'Only an owner can make admin or bot tokens.' } }, 403);
    const token = newToken();
    const org = await orgId();
    const { rows } = await pool.query<{ id: string; expires_at: string }>(
      `INSERT INTO tokens (org_id, user_id, name, hash, scope, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7)) RETURNING id, expires_at`,
      [org, bot ? null : user.id, name, hashToken(token), scope, user.id, days]);
    await pool.query(`INSERT INTO audit_events (org_id, actor, token_id, action, target) VALUES ($1, $2, $3, 'token.created', $4)`, [org, user.id, rows[0]!.id, `${scope}:${name}`]);
    return c.json({ id: rows[0]!.id, token, expires_at: rows[0]!.expires_at }, 201);
  });
  exclude('post', '/api/tokens', 'registry credentials: managed by the person on the token page, never by an agent');

  app.delete('/api/tokens/:id', async (c) => {
    const user = member(c);
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/i.test(id)) return c.json({ error: { code: 'not_found', message: 'No such token.' } }, 404);
    const org = await orgId();
    const revoked = await tx(async (db) => {
      const { rowCount } = await db.query(
        `UPDATE tokens SET revoked_at = now() WHERE id = $1 AND org_id = $2 AND revoked_at IS NULL
            AND (user_id = $3 OR (user_id IS NULL AND $4))`, [id, org, user.id, user.role === 'owner']);
      if (!rowCount) return false;
      await db.query(`INSERT INTO audit_events (org_id, actor, token_id, action, target) VALUES ($1, $2, $3, 'token.revoked', $4)`, [org, user.id, id, id]);
      return true;
    });
    if (!revoked) return c.json({ error: { code: 'not_found', message: 'No such token.' } }, 404);
    return c.json({ revoked: id });
  });
  exclude('delete', '/api/tokens/:id', 'registry credentials: managed by the person on the token page, never by an agent');

  api(app, 'get', '/api/modules', { summary: 'The registry’s modules: its owner, and each module’s name, description and latest commit.' }, async (c) => {
    member(c);
    const org = await theOrg();
    return c.json({ org: org.name, modules: await listModules(org.id) });
  });

  deviceApprovalRoutes(app);
  browseRoutes(app);
}
