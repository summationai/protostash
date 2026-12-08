// The registry's owner (README: Deploy your own copy): REGISTRY_OWNER renames the one organization at start; unset, an
// empty registry takes the app's name and one with modules keeps its owner. A bad REGISTRY_OWNER stops the process with
// what it takes; an app name that can't be an owner is logged and the owner kept. Runs against a throwaway local
// Postgres (skipped without one), except the REGISTRY_OWNER check, which refuses before any query.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { after, test } from 'node:test';

const db = `bsr_owner_${process.pid}`;
const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
if (pg) for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
const { ownerFromConfig, theOrg } = await import('./registry/tokens.ts');
const { pool } = await import('./db.ts');
after(async () => { await pool.end(); if (pg) spawnSync('dropdb', ['--if-exists', db]); });
const skip = !pg && 'no local Postgres (createdb failed)';

test('REGISTRY_OWNER: a name that can’t be an owner is refused with what it takes, before any query', async () => {
  for (const bad of ['Acme', 'a', '1acme', 'acme_co']) {
    process.env.REGISTRY_OWNER = bad;
    await assert.rejects(ownerFromConfig('my-bsr'), /isn't an owner name: 2 to 48 lowercase letters, digits and hyphens/);
  }
  delete process.env.REGISTRY_OWNER;
});

test('unset, an empty registry takes the app’s name; an app name that can’t be an owner logs to set REGISTRY_OWNER and keeps the owner', { skip }, async () => {
  delete process.env.REGISTRY_OWNER;
  await ownerFromConfig('my-bsr');
  assert.equal((await theOrg()).name, 'my-bsr');
  const write = process.stderr.write;
  let logged = '';
  process.stderr.write = ((line: string) => { logged += line; return true; }) as typeof process.stderr.write;
  try { await ownerFromConfig('This app'); } finally { process.stderr.write = write; }
  assert.match(logged, /"level":"error".*set REGISTRY_OWNER/, 'logged at error level, not thrown, so the app keeps running');
  assert.equal((await theOrg()).name, 'my-bsr', 'the registry keeps its current owner');
});

test('set, it renames; unset again, a registry with modules keeps its owner', { skip }, async () => {
  process.env.REGISTRY_OWNER = 'acme';
  await ownerFromConfig('my-bsr');
  assert.equal((await theOrg()).name, 'acme');
  delete process.env.REGISTRY_OWNER;
  await pool.query("INSERT INTO modules (org_id, name) VALUES ($1, 'common')", [(await theOrg()).id]);
  await ownerFromConfig('my-bsr');
  assert.equal((await theOrg()).name, 'acme', 'a registry with modules keeps its owner');
});
