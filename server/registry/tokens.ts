// Registry tokens: what the buf CLI (Authorization: Bearer) and package managers (Basic, password = token) present.
// A token is "sbr_" + 32 random bytes in base64url; only its SHA-256 is stored, and it's shown once, when made.
import { createHash, randomBytes } from 'node:crypto';
import type { Context } from 'hono';
import { pool } from '../db.ts';
import { log } from '../log.ts';
import { APP_NAME } from '../mcp/app-name.ts';
import { ConnectError } from './connect.ts';
import { READ_ONLY, SUSPENDED } from './suspend.ts';

export type Scope = 'read' | 'write' | 'admin';
const RANK: Record<Scope, number> = { read: 0, write: 1, admin: 2 };

export type Caller = { tokenId: string; orgId: string; orgName: string; userId: string | null; userEmail: string | null; userName: string | null; scope: Scope };

// The registry has one organization, the row 0006_registry made. It's read as a row, never by its name: a mirror masks
// names, so a lookup by name finds nothing there. Any other count is an error, never a guess at which org is meant.
export async function theOrg(): Promise<{ id: string; name: string }> {
  const { rows } = await pool.query<{ id: string; name: string }>('SELECT id, name FROM orgs LIMIT 2');
  if (rows.length !== 1) throw new Error(`the registry has ${rows.length ? 'more than one organization' : 'no organization'}; it serves exactly one`);
  return rows[0]!;
}

// The owner in module paths, <host>/<owner>/<module>. REGISTRY_OWNER, when set, renames the one organization at start.
// Unset, a registry with no modules yet takes the app's own name, so a copy (the README's "Host your own copy")
// needs no setting; one that has modules keeps its owner, since renaming it would break every buf.yaml that names it.
// A bad REGISTRY_OWNER stops the process: a person set it, and the error says what it takes.
export async function ownerFromConfig(appName = APP_NAME): Promise<void> {
  const set = process.env.REGISTRY_OWNER?.trim();
  if (set && !OWNER.test(set)) throw new Error(`REGISTRY_OWNER "${set}" isn't an owner name: 2 to 48 lowercase letters, digits and hyphens, starting with a letter`);
  const org = await theOrg();
  let owner = set;
  if (!owner) {
    if ((await pool.query('SELECT 1 FROM modules LIMIT 1')).rowCount) return;
    // Logged, not thrown: a throw here restarts web and the worker in a loop. The registry keeps its current owner.
    if (!OWNER.test(appName)) return log.error(`the app's name "${appName}" can't be the registry's owner (2 to 48 lowercase letters, digits and hyphens, starting with a letter): set REGISTRY_OWNER in agentcloud.toml's env`, { owner: org.name });
    owner = appName;
  }
  if (owner !== org.name) await pool.query('UPDATE orgs SET name = $1 WHERE id = $2', [owner, org.id]);
}
const OWNER = /^[a-z][a-z0-9-]{1,47}$/;

export const hashToken = (token: string) => createHash('sha256').update(token).digest();
export const newToken = () => `sbr_${randomBytes(32).toString('base64url')}`;

// The token from an Authorization header: "Bearer <token>", or "Basic base64(<anything>:<token>)" as pip and uv send.
export function tokenFrom(header: string | undefined): string | null {
  if (!header) return null;
  const [kind, value] = header.split(' ', 2);
  if (!value) return null;
  if (kind?.toLowerCase() === 'bearer') return value.trim();
  if (kind?.toLowerCase() === 'basic') {
    const decoded = Buffer.from(value, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    return i >= 0 ? decoded.slice(i + 1) : null;
  }
  return null;
}

export async function caller(c: Context, need: Scope): Promise<Caller> {
  const token = tokenFrom(c.req.header('authorization'));
  if (!token || !token.startsWith('sbr_')) throw new ConnectError('unauthenticated', 'missing or malformed token: run `buf registry login`');
  const { rows } = await pool.query<{ id: string; org_id: string; org_name: string; user_id: string | null; email: string | null; name: string | null; scope: Scope }>(
    `UPDATE tokens t SET last_used_at = now()
       FROM orgs o
      WHERE t.hash = $1 AND t.revoked_at IS NULL AND t.expires_at > now() AND o.id = t.org_id
      RETURNING t.id, t.org_id, o.name AS org_name, t.user_id, t.scope,
                (SELECT email FROM users u WHERE u.id = t.user_id) AS email,
                (SELECT name FROM users u WHERE u.id = t.user_id) AS name`,
    [hashToken(token)]);
  const row = rows[0];
  if (!row) throw new ConnectError('unauthenticated', 'token is unknown, expired or revoked');
  if (RANK[row.scope] < RANK[need]) throw new ConnectError('permission_denied', `this token's scope is ${row.scope}; ${need} is needed`);
  // REGISTRY_SUSPENDED=read: any call that needs more than read (a push, a new module, a package copy) is refused, after
  // the token and its scope are checked, so a bad or too-narrow token still hears that first (clearing the switch wouldn't
  // let it through). failed_precondition: suspend.ts says why.
  if (SUSPENDED === 'read' && need !== 'read') throw new ConnectError('failed_precondition', READ_ONLY);
  return { tokenId: row.id, orgId: row.org_id, orgName: row.org_name, userId: row.user_id, userEmail: row.email, userName: row.name, scope: row.scope };
}
