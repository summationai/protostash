// REGISTRY_ADMINS: an address listed there counts as an owner everywhere the code asks for one, though agent.cloud gives
// that person no role (they aren't in the hosting organization), and the role is worked out per request, never stored.
// PARITY_REPORT_TO's list replaces the owners as the daily email's recipients. Runs against a throwaway local Postgres
// (skipped without one), on agent.cloud's own sign-in (cookie sessions); admins-edge.test.ts covers the edge.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { after, test } from 'node:test';

const db = `bsr_admins_${process.pid}`;
const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
if (pg) for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
process.env.AGC_AUTH_URL ||= 'http://127.0.0.1:9';
process.env.AGC_AUTH_TOKEN ||= 'test-token-not-a-secret';
// Mixed case, spaces and an empty entry: the list is matched trimmed and case-insensitively.
process.env.REGISTRY_ADMINS = ' Buyer@Example.TEST , ,second@example.test';

const { app } = await import('./app.ts');
const { pool } = await import('./db.ts');
const { pageGate } = await import('./registry/pages.ts');
const { parityRecipients } = await import('./registry/parity.ts');
after(async () => { await pool.end(); if (pg) spawnSync('dropdb', ['--if-exists', db]); });
const skip = !pg && 'no local Postgres (createdb failed)';

const BUYER = '00000000-0000-4000-8000-0000000000c1', STRANGER = '00000000-0000-4000-8000-0000000000c2';
const same = { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' };
async function signedIn(id: string, email: string, role: string | null) {
  await pool.query('INSERT INTO users (id, email, role) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET email = $2, role = $3', [id, email, role]);
  const raw = randomBytes(32).toString('base64url');
  await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, checked_at) VALUES ($1, $2, now() + interval '1 hour', now())", [createHash('sha256').update(raw).digest('hex'), id]);
  return `__Host-session=${raw}`;
}
const storedRole = async (id: string) => (await pool.query<{ role: string | null }>('SELECT role FROM users WHERE id = $1', [id])).rows[0]!.role;
const me = async (cookie: string) => (await (await app.request('/api/me', { headers: { cookie } })).json() as { user: { role: string | null } }).user;
const token = (cookie: string, body: object) => app.request('/api/tokens', { method: 'POST', headers: { ...same, cookie }, body: JSON.stringify(body) });
let codes = 0;
async function pendingDevice() {
  const n = codes++;
  const code = `BCDF-GHJ${'KLMN'[n]}`;
  await pool.query(`INSERT INTO device_grants (org_id, device_hash, user_code, expires_at) SELECT id, $1, $2, now() + interval '10 minutes' FROM orgs`, [randomBytes(16), code]);
  return code;
}

test('a listed address with role null is an owner: /api/me, admin and bot tokens, device approval at admin scope, the page gate', { skip }, async () => {
  // The address differs in case from the list's entry: matched case-insensitively.
  const cookie = await signedIn(BUYER, 'buyer@example.test', null);
  assert.equal((await me(cookie)).role, 'owner');
  assert.equal((await token(cookie, { name: 'ci', scope: 'admin' })).status, 201);
  assert.equal((await token(cookie, { name: 'bot', scope: 'write', bot: true })).status, 201);
  const list = await (await app.request('/api/tokens', { headers: { cookie } })).json() as { owner: boolean; tokens: { bot: boolean }[] };
  assert.equal(list.owner, true);
  assert.ok(list.tokens.some((t) => t.bot), 'an owner sees the bot token');
  const code = await pendingDevice();
  const shown = await (await app.request(`/api/device/${code}`, { headers: { cookie } })).json() as { scope: string };
  assert.equal(shown.scope, 'admin');
  const decided = await app.request('/api/device/decide', { method: 'POST', headers: { ...same, cookie }, body: JSON.stringify({ code, approve: true }) });
  assert.equal(decided.status, 200);
  assert.equal((await decided.json() as { scope: string }).scope, 'admin');
  const home = await pageGate('/', cookie); // the buyer's first screen: the registry, not "No access"
  assert.equal(home.response, null);
  assert.equal(home.response === null && home.signedIn, true);
  // The /agents pages' owner controls (mcp/agents.ts person()) see an owner too.
  assert.equal((await (await app.request('/mcp/agents', { headers: { cookie, host: 'localhost' } })).json() as { owner: boolean }).owner, true);
  // Never written: users.role is still what agent.cloud said, null.
  assert.equal(await storedRole(BUYER), null);
});

test('an address in the list matches whatever its case at sign-in', { skip }, async () => {
  const cookie = await signedIn('00000000-0000-4000-8000-0000000000c3', '  SECOND@EXAMPLE.test', null);
  assert.equal((await me(cookie)).role, 'owner');
  assert.equal(await storedRole('00000000-0000-4000-8000-0000000000c3'), null);
});

test('an unlisted person with role null is still refused, and a listed member counts as an owner', { skip }, async () => {
  const cookie = await signedIn(STRANGER, 'stranger@example.test', null);
  assert.equal((await me(cookie)).role, null);
  assert.equal((await token(cookie, { name: 'x', scope: 'read' })).status, 403);
  assert.equal((await app.request('/api/modules', { headers: { cookie } })).status, 403);
  const home = await pageGate('/', cookie);
  assert.equal(home.response?.status, 403);
  // A near miss is no match: the list holds whole addresses, not suffixes.
  const near = await signedIn('00000000-0000-4000-8000-0000000000c4', 'xbuyer@example.test', null);
  assert.equal((await me(near)).role, null);
  // A member of the organization who is also listed gets an owner's power, and their stored role stays member.
  const member = await signedIn('00000000-0000-4000-8000-0000000000c5', 'Second@example.test', 'member');
  assert.equal((await token(member, { name: 'ci', scope: 'admin' })).status, 201);
  assert.equal(await storedRole('00000000-0000-4000-8000-0000000000c5'), 'member');
});

async function revocableToken() {
  const member = '00000000-0000-4000-8000-0000000000c6';
  const cookie = await signedIn(member, 'member@example.test', 'member');
  const created = await token(cookie, { name: 'ci', scope: 'read' });
  assert.equal(created.status, 201);
  const { id } = await created.json() as { id: string };
  const revoke = () => app.request(`/api/tokens/${id}`, { method: 'DELETE', headers: { ...same, cookie }, body: '{}' });
  const revokedAt = async () => (await pool.query('SELECT revoked_at FROM tokens WHERE id = $1', [id])).rows[0]!.revoked_at;
  return { id, revoke, revokedAt };
}

test('a member can revoke their token exactly once and the revocation is audited', { skip }, async () => {
  const { id, revoke, revokedAt } = await revocableToken();
  const res = await revoke();
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { revoked: id });
  assert.notEqual(await revokedAt(), null);
  assert.equal((await revoke()).status, 404);
  const { rows } = await pool.query("SELECT token_id, target FROM audit_events WHERE action = 'token.revoked' AND token_id = $1", [id]);
  assert.deepEqual(rows, [{ token_id: id, target: id }]);
});

test('rejecting the revocation audit insert leaves the token unrevoked', { skip }, async () => {
  const { id, revoke, revokedAt } = await revocableToken();
  // Force only the new audit insert to fail in this throwaway database.
  await pool.query("ALTER TABLE audit_events ADD CONSTRAINT reject_revocation CHECK (action <> 'token.revoked') NOT VALID");
  try {
    assert.equal((await revoke()).status, 500);
    assert.equal(await revokedAt(), null);
  } finally {
    await pool.query('ALTER TABLE audit_events DROP CONSTRAINT reject_revocation');
  }
  assert.equal((await revoke()).status, 200);
  assert.notEqual(await revokedAt(), null);
});

test('the MCP path, an agent acting as the person, sees the same effective role', { skip }, async () => {
  // The in-process call the MCP module makes for a tool (mcp/server.ts): its person rides in Bindings.mcp.
  const as = (id: string, email: string) => app.request('/api/me', {}, { mcp: { user: { id, email, name: null, role: null }, via: 'Claude' } });
  assert.equal((await (await as(BUYER, 'buyer@example.test')).json() as { user: { role: string | null } }).user.role, 'owner');
  assert.equal((await (await as(STRANGER, 'stranger@example.test')).json() as { user: { role: string | null } }).user.role, null);
  // End to end: OAuth on the person's sign-in, then tools/call through /mcp. get_modules goes through member().
  const connect = async (cookie: string) => {
    const reg = await app.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:43210/cb'], client_name: 'Claude', token_endpoint_auth_method: 'none' }) });
    const { client_id } = await reg.json() as { client_id: string };
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: 'http://127.0.0.1:43210/cb', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: 'http://localhost/mcp', state: 's' });
    const auth = await app.request(`/oauth/authorize?${q}`, { headers: { cookie, host: 'localhost' } });
    const request = new URL(auth.headers.get('location')!, 'http://localhost').searchParams.get('request')!;
    const decided = await app.request('/mcp/agents/consent', { method: 'POST', headers: { ...same, cookie }, body: JSON.stringify({ request, allow: true, scope: 'read' }) });
    const code = new URL((await decided.json() as { redirect: string }).redirect).searchParams.get('code')!;
    const tok = await app.request('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', host: 'localhost' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: 'http://127.0.0.1:43210/cb', code_verifier: verifier, resource: 'http://localhost/mcp' }) });
    return (await tok.json() as { access_token: string }).access_token;
  };
  const call = async (bearer: string, name: string) => (await (await app.request('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost', authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }) })).json() as { result: { content: { text: string }[]; isError?: boolean } }).result;
  const buyer = await connect(await signedIn(BUYER, 'buyer@example.test', null));
  assert.match((await call(buyer, 'get_me')).content[0]!.text, /"role":\s*"owner"/);
  const modules = await call(buyer, 'get_modules');
  assert.ok(!modules.isError, modules.content[0]!.text);
  const stranger = await connect(await signedIn(STRANGER, 'stranger@example.test', null));
  assert.match((await call(stranger, 'get_me')).content[0]!.text, /"role":\s*null/);
  const refused = await call(stranger, 'get_modules');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0]!.text, /Only people in the organization/);
  assert.equal(await storedRole(BUYER), null);
});

test('PARITY_REPORT_TO: one address or a comma-separated list replaces the owners; unset, the owners get it', { skip }, async () => {
  await pool.query("INSERT INTO users (id, email, role) VALUES ('00000000-0000-4000-8000-0000000000c9', 'owner@example.test', 'owner') ON CONFLICT (id) DO NOTHING");
  const before = process.env.PARITY_REPORT_TO;
  try {
    delete process.env.PARITY_REPORT_TO;
    assert.deepEqual(await parityRecipients(), ['owner@example.test']);
    process.env.PARITY_REPORT_TO = 'buyer@example.test';
    assert.deepEqual(await parityRecipients(), ['buyer@example.test']);
    process.env.PARITY_REPORT_TO = ' buyer@example.test, ,ops@example.test ';
    assert.deepEqual(await parityRecipients(), ['buyer@example.test', 'ops@example.test']);
    process.env.PARITY_REPORT_TO = ' , ';
    assert.deepEqual(await parityRecipients(), ['owner@example.test']); // names no one: as if unset
  } finally {
    if (before === undefined) delete process.env.PARITY_REPORT_TO; else process.env.PARITY_REPORT_TO = before;
  }
});
