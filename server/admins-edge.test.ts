// REGISTRY_ADMINS behind the edge (AUTH-5): the gate says who's signed in, and an address on the list counts as an owner
// though the gate sends no owner role for it, on the API and on the /agents pages, which read the gate's role header
// directly. Never written to users.role, which keeps the gate's own answer. Its own process, with AGC_AUTH_PROVIDER=edge,
// and a throwaway local Postgres (skipped without one).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { after, test } from 'node:test';

const db = `bsr_admins_edge_${process.pid}`;
const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
if (pg) for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
process.env.AGC_AUTH_PROVIDER = 'edge';
process.env.AGC_AUTH_URL ||= 'http://127.0.0.1:9';
process.env.AGC_AUTH_TOKEN ||= 'test-token-not-a-secret';
process.env.REGISTRY_ADMINS = 'Buyer@Example.test';

const { app } = await import('./app.ts');
const { pool } = await import('./db.ts');
after(async () => { await pool.end(); if (pg) spawnSync('dropdb', ['--if-exists', db]); });
const skip = !pg && 'no local Postgres (createdb failed)';

// What the gate puts on a request from someone outside the organization: who they are, and no role.
const gate = (email: string) => ({ host: 'localhost', 'x-agc-user-email': email, 'x-agc-user-name': 'Pat' });
const same = { 'content-type': 'application/json', origin: 'http://localhost' };

test('edge: a listed address is an owner without the gate’s owner role, and users.role keeps the gate’s answer', { skip }, async () => {
  const buyer = gate('BUYER@example.test');
  assert.equal((await (await app.request('/api/me', { headers: buyer })).json() as { user: { role: string } }).user.role, 'owner');
  const made = await app.request('/api/tokens', { method: 'POST', headers: { ...buyer, ...same }, body: JSON.stringify({ name: 'ci', scope: 'admin', bot: true }) });
  assert.equal(made.status, 201);
  assert.equal((await (await app.request('/mcp/agents', { headers: buyer })).json() as { owner: boolean }).owner, true);
  const { rows: [row] } = await pool.query<{ role: string | null }>("SELECT role FROM users WHERE email = 'buyer@example.test'");
  assert.equal(row!.role, 'member'); // what edgeUser wrote from the gate's (absent) role header, not 'owner'
});

test('edge: an unlisted address without the gate’s owner role gets no owner controls', { skip }, async () => {
  const other = gate('other@example.test');
  assert.equal((await (await app.request('/api/me', { headers: other })).json() as { user: { role: string } }).user.role, 'member');
  const made = await app.request('/api/tokens', { method: 'POST', headers: { ...other, ...same }, body: JSON.stringify({ name: 'ci', scope: 'admin' }) });
  assert.equal(made.status, 403);
  assert.equal((await (await app.request('/mcp/agents', { headers: other })).json() as { owner: boolean }).owner, false);
});
