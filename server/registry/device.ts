// buf registry login's OAuth 2.0 device flow (RFC 8628), as the buf CLI speaks it (bufbuild/buf private/pkg/oauth2):
//   POST /oauth2/device/registration   JSON {client_name}         -> {client_id, client_id_issued_at}
//   POST /oauth2/device/authorization  form client_id             -> {device_code, user_code, verification_uri(_complete), expires_in, interval}
//   POST /oauth2/device/token          form client_id, device_code, grant_type -> {access_token, token_type} or {error}
// The CLI opens /device?code=XXXX-XXXX in the browser; a person signed in through agent.cloud approves it, and the CLI's
// next poll gets a new registry token. Only a hash of the device code is stored, and the token is minted at that poll.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../auth.ts';
import { pool, tx } from '../db.ts';
import { exclude } from '../mcp/index.ts';
import { member } from './member.ts';
import { LOCKED, READ_ONLY, SUSPENDED } from './suspend.ts';
import { hashToken, newToken, theOrg } from './tokens.ts';

const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
const EXPIRES_S = 600;
const INTERVAL_S = 5;
const TOKEN_DAYS = 90;
const LETTERS = 'BCDFGHJKLMNPQRSTVWXZ'; // no vowels, so a code never spells a word

const hash = (s: string) => createHash('sha256').update(s).digest();
const userCode = () => Array.from({ length: 8 }, (_, i) => (i === 4 ? '-' : '') + LETTERS[randomInt(LETTERS.length)]).join('');
const appUrl = (c: Context) => process.env.AGENTCLOUD_APP_URL?.replace(/\/+$/, '') ?? `https://${c.req.header('host')}`;
const oauthError = (c: Context, error: string, description: string, status: 400 | 401 | 423 = 400) =>
  c.json({ error, error_description: description }, status);

async function form(c: Context): Promise<URLSearchParams> {
  const type = c.req.header('content-type') ?? '';
  if (!type.startsWith('application/x-www-form-urlencoded')) return new URLSearchParams();
  const text = await c.req.text();
  return text.length > 4096 ? new URLSearchParams() : new URLSearchParams(text);
}

const orgId = async () => (await theOrg()).id;

// The CLI-facing endpoints: no cookies, no sign-in (agentcloud.toml [auth] public), JSON answers only.
export function deviceFlowRoutes(app: Hono<Env>) {
  app.post('/oauth2/device/registration', async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return oauthError(c, 'invalid_client_metadata', 'The registration body must be a JSON object.');
    }
    // Clients aren't stored: the id only names the CLI on the approval page.
    return c.json({ client_id: `bsr_${randomBytes(12).toString('hex')}`, client_id_issued_at: Math.floor(Date.now() / 1000) });
  });

  app.post('/oauth2/device/authorization', async (c) => {
    // REGISTRY_SUSPENDED=read: no new grant either. A grant is a row, and anyone may ask for one, so a read-only registry
    // writes none; it couldn't be approved or redeemed anyway. 423, the switch's own status, which the smoke step that
    // starts a login also accepts (agentcloud.toml): this is the one refusal under "read" that a smoke flow reaches.
    if (SUSPENDED) return oauthError(c, 'access_denied', READ_ONLY, LOCKED);
    const f = await form(c);
    const clientId = f.get('client_id') ?? '';
    if (!/^bsr_[0-9a-f]{24}$/.test(clientId)) return oauthError(c, 'invalid_client', 'unknown client_id: register first', 401);
    const deviceCode = randomBytes(32).toString('base64url');
    let code = '';
    for (let tries = 0; ; tries++) {
      code = userCode();
      const { rowCount } = await pool.query(
        `INSERT INTO device_grants (org_id, client_name, device_hash, user_code, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5)) ON CONFLICT (user_code) DO NOTHING`,
        [await orgId(), 'buf CLI', hash(deviceCode), code, EXPIRES_S]);
      if (rowCount) break;
      if (tries > 5) throw new Error('could not pick a free user code');
    }
    const base = appUrl(c);
    return c.json({
      device_code: deviceCode, user_code: code,
      verification_uri: `${base}/device`, verification_uri_complete: `${base}/device?code=${code}`,
      expires_in: EXPIRES_S, interval: INTERVAL_S,
    });
  });

  app.post('/oauth2/device/token', async (c) => {
    // REGISTRY_SUSPENDED=read: no new token, even for a grant approved before the switch. Before any row is touched, and
    // access_denied, which ends the CLI's polling (authorization_pending or slow_down would keep it asking).
    if (SUSPENDED) return oauthError(c, 'access_denied', READ_ONLY);
    const f = await form(c);
    if (f.get('grant_type') !== GRANT_TYPE) return oauthError(c, 'unsupported_grant_type', `grant_type must be ${GRANT_TYPE}`);
    const deviceCode = f.get('device_code') ?? '';
    if (!deviceCode || deviceCode.length > 100) return oauthError(c, 'invalid_grant', 'device_code is missing');
    const out = await tx(async (db) => {
      const { rows } = await db.query<{ id: string; org_id: string; status: string; user_id: string | null; scope: string | null; expired: boolean; too_soon: boolean }>(
        `SELECT id, org_id, status, user_id, scope, expires_at < now() AS expired,
                coalesce(last_poll_at > now() - make_interval(secs => $2), false) AS too_soon
           FROM device_grants WHERE device_hash = $1 FOR UPDATE`, [hash(deviceCode), INTERVAL_S - 1]);
      const g = rows[0];
      if (!g) return { error: 'invalid_grant', description: 'unknown device_code' };
      if (g.status === 'redeemed') return { error: 'invalid_grant', description: 'this code was already used' };
      if (g.expired) return { error: 'expired_token', description: 'the code expired: run buf registry login again' };
      if (g.status === 'denied') return { error: 'access_denied', description: 'the sign-in was declined' };
      await db.query('UPDATE device_grants SET last_poll_at = now() WHERE id = $1', [g.id]);
      if (g.too_soon) return { error: 'slow_down', description: `poll at most every ${INTERVAL_S} seconds` };
      if (g.status === 'pending') return { error: 'authorization_pending', description: 'waiting for approval in the browser' };
      const token = newToken();
      const t = await db.query<{ id: string }>(
        `INSERT INTO tokens (org_id, user_id, name, hash, scope, created_by, expires_at)
         VALUES ($1, $2, 'buf CLI (device sign-in)', $3, $4, $2, now() + make_interval(days => $5)) RETURNING id`,
        [g.org_id, g.user_id, hashToken(token), g.scope, TOKEN_DAYS]);
      await db.query("UPDATE device_grants SET status = 'redeemed', token_id = $2 WHERE id = $1", [g.id, t.rows[0]!.id]);
      await db.query(`INSERT INTO audit_events (org_id, actor, token_id, action, target) VALUES ($1, $2, $3, 'token.created', 'device sign-in')`,
        [g.org_id, g.user_id, t.rows[0]!.id]);
      return { token };
    });
    if ('token' in out) return c.json({ access_token: out.token, token_type: 'Bearer', expires_in: TOKEN_DAYS * 86_400 });
    return oauthError(c, out.error!, out.description!);
  });
}

const Decide = z.object({ code: z.string().regex(/^[A-Z]{4}-[A-Z]{4}$/), approve: z.boolean() });

// The approval page's API, for signed-in people (the session middleware runs on /api/*).
export function deviceApprovalRoutes(app: Hono<Env>) {

  app.get('/api/device/:code', async (c) => {
    member(c);
    const code = (c.req.param('code') ?? '').toUpperCase();
    const { rows } = await pool.query(
      `SELECT user_code, client_name, status, expires_at, expires_at < now() AS expired FROM device_grants WHERE user_code = $1`, [code]);
    if (!rows[0]) return c.json({ error: { code: 'not_found', message: 'No such code. Check it against your terminal.' } }, 404);
    return c.json({ grant: rows[0], scope: c.get('user')!.role === 'owner' ? 'admin' : 'write' });
  });
  exclude('get', '/api/device/:code', 'a registry sign-in approval: a person approves it in the browser, never an agent');

  app.post('/api/device/decide', async (c) => {
    const user = member(c);
    const parsed = Decide.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'invalid', message: 'Send the code and approve: true or false.' } }, 400);
    const { code, approve } = parsed.data;
    const scope = user.role === 'owner' ? 'admin' : 'write';
    const { rowCount } = await pool.query(
      `UPDATE device_grants SET status = $2, user_id = $3, scope = $4
        WHERE user_code = $1 AND status = 'pending' AND expires_at > now()`,
      [code, approve ? 'approved' : 'denied', user.id, approve ? scope : null]);
    if (!rowCount) return c.json({ error: { code: 'not_pending', message: 'This code expired or was already used. Run buf registry login again.' } }, 409);
    return c.json({ status: approve ? 'approved' : 'denied', scope: approve ? scope : null });
  });
  exclude('post', '/api/device/decide', 'a registry sign-in approval: a person approves it in the browser, never an agent');
}
