// For suspend-read.test.ts and suspend-all.test.ts: a throwaway local Postgres, the app with REGISTRY_SUSPENDED set before
// it's imported (the setting is read once, at start, and node --test runs each file in its own process), and the state a
// registry has before the switch: a member and an owner signed in, a token of each scope, an approved and a pending
// device grant, a module and one package in each feed.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { after } from 'node:test';

export async function suspendedApp(mode: 'read' | 'all') {
  const db = `bsr_suspend_${mode}_${process.pid}`;
  const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
  if (pg) for (const file of readdirSync(new URL('../../migrations/', import.meta.url)).sort()) {
    const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
  process.env.AGC_AUTH_URL ||= 'http://127.0.0.1:9';
  process.env.AGC_AUTH_TOKEN ||= 'test-token-not-a-secret';
  process.env.REGISTRY_SUSPENDED = mode;
  const { app } = await import('../app.ts');
  const { pool } = await import('../db.ts');
  const { hashToken, theOrg } = await import('../registry/tokens.ts');
  after(async () => { await pool.end(); if (pg) spawnSync('dropdb', ['--if-exists', db]); });
  const skip = !pg && 'no local Postgres (createdb failed)';
  // Without Postgres only the checks that touch no row run; the rest are skipped, as in the other tests.
  return pg ? { ...(await seed()), skip } : { ...({} as Awaited<ReturnType<typeof seed>>), app, skip };

  async function seed() {
    const MEMBER = '00000000-0000-4000-8000-0000000000c1', OWNER = '00000000-0000-4000-8000-0000000000c2';
    const org = await theOrg();
    async function signedIn(id: string, role: string) {
      await pool.query('INSERT INTO users (id, email, role) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET role = $3', [id, `${id.slice(-2)}@example.test`, role]);
      const raw = randomBytes(32).toString('base64url');
      await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, checked_at) VALUES ($1, $2, now() + interval '1 hour', now())", [createHash('sha256').update(raw).digest('hex'), id]);
      return `__Host-session=${raw}`;
    }
    const member = await signedIn(MEMBER, 'member');
    const owner = await signedIn(OWNER, 'owner');
    const tokens = {} as Record<'read' | 'write' | 'admin', string>;
    for (const scope of ['read', 'write', 'admin'] as const) {
      tokens[scope] = `sbr_${randomBytes(32).toString('base64url')}`;
      await pool.query(`INSERT INTO tokens (org_id, user_id, name, hash, scope, created_by, expires_at) VALUES ($1, $2, $3, $4, $5, $2, now() + interval '1 day')`,
        [org.id, OWNER, `${scope} token`, hashToken(tokens[scope]), scope]);
    }
    const { rows: [tokenRow] } = await pool.query<{ id: string }>("SELECT id FROM tokens WHERE scope = 'read'");
    // Approved before the switch, so redeeming it is the only step left; and one still waiting for approval.
    const approvedCode = randomBytes(32).toString('base64url');
    await pool.query(`INSERT INTO device_grants (org_id, client_name, device_hash, user_code, status, user_id, scope, expires_at)
      VALUES ($1, 'buf CLI', $2, 'BCDF-GHJK', 'approved', $3, 'write', now() + interval '10 minutes')`, [org.id, createHash('sha256').update(approvedCode).digest(), MEMBER]);
    await pool.query(`INSERT INTO device_grants (org_id, client_name, device_hash, user_code, expires_at)
      VALUES ($1, 'buf CLI', $2, 'LMNP-QRST', now() + interval '10 minutes')`, [org.id, createHash('sha256').update(randomBytes(32)).digest()]);
    await pool.query("INSERT INTO modules (org_id, name) VALUES ($1, 'common')", [org.id]);
    const pkg = (registry: string, name: string, filename: string) => pool.query(
      `INSERT INTO sdk_packages (org_id, registry, name, version, filename, plugin, module, sha256, sha1, sha512, size, storage_key, source)
       VALUES ($1, $2, $3, '1.0.0', $4, 'p', 'common', $5, $6, $7, 1, 'k', 'copied')`,
      [org.id, registry, name, filename, Buffer.alloc(32), Buffer.alloc(20), Buffer.alloc(64)]);
    await pkg('python', 'acme-common-protocolbuffers-python', 'acme_common_protocolbuffers_python-1.0.0-py3-none-any.whl');
    await pkg('npm', '@buf/acme_common.bufbuild_es', 'acme_common.bufbuild_es-1.0.0.tgz');

    const json = { 'content-type': 'application/json', host: 'localhost' };
    const same = { ...json, origin: 'http://localhost' };
    return {
      app, pool, skip, org, member, owner, tokens, tokenId: tokenRow!.id, approvedCode,
      // The buf CLI's Connect call, as `buf curl` makes it (JSON); a package manager's Basic auth; the pages' API.
      rpc: (path: string, token: string, body: unknown = {}) => app.request(`/${path}`, { method: 'POST', headers: { ...json, authorization: `Bearer ${token}` }, body: JSON.stringify(body) }),
      basic: (path: string, token: string) => app.request(path, { headers: { host: 'localhost', authorization: `Basic ${Buffer.from(`pip:${token}`).toString('base64')}` } }),
      page: (method: string, path: string, cookie: string, body?: unknown) => app.request(path, { method, headers: { ...same, cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
      form: (path: string, body: Record<string, string>) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'localhost' }, body: new URLSearchParams(body) }),
      mcp: (token: string) => app.request('/mcp', { method: 'POST', headers: { ...json, authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_modules', arguments: {} } }) }),
      count: async (sql: string) => (await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`)).rows[0]!.n,
    };
  }
}
