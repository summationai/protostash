// Plugin sets (registry/toolchain.ts SETS): every commit gets every set's packages, and nothing stored is ever rebuilt.
// The startup backfill queues a commit missing any set, the job's missingSets names just those sets, and a commit that
// has them all is left alone. Runs against a throwaway local Postgres (skipped without one); generating the code needs
// the image's toolchain, which the mirror proof exercises.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { after, test } from 'node:test';

const db = `bsr_sdk_sets_${process.pid}`;
const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
if (pg) for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
const skip = !pg && 'no local Postgres (createdb failed)';

const { pool } = await import('./db.ts');
const { missingSets, queueMissingSdks } = await import('./registry/sdk.ts');
const { SETS } = await import('./registry/toolchain.ts');
const { pythonName, pythonVersion } = await import('./registry/packages.ts');
after(async () => { await pool.end(); spawnSync('dropdb', ['--if-exists', '--force', db]); });

const commit = async (module: string) => {
  const org = (await pool.query<{ id: string; name: string }>('SELECT id, name FROM orgs LIMIT 1')).rows[0]!;
  const m = (await pool.query<{ id: string }>('INSERT INTO modules (org_id, name) VALUES ($1, $2) RETURNING id', [org.id, module])).rows[0]!;
  const c = (await pool.query<{ id: string; created_at: Date }>(`INSERT INTO commits (org_id, module_id, b5) VALUES ($1, $2, decode(repeat('ab', 64), 'hex')) RETURNING id, created_at`, [org.id, m.id])).rows[0]!;
  return { org, module, ...c };
};
// A stored Python package of one set, as the worker writes it (the bytes don't matter here).
const stored = async (c: Awaited<ReturnType<typeof commit>>, set: (typeof SETS)[number], plugin: 'protocolbuffers/python' | 'grpc/python') => {
  const name = pythonName(c.org.name, c.module, plugin), version = pythonVersion(plugin, c.created_at, c.id, set);
  await pool.query(
    `INSERT INTO sdk_packages (org_id, registry, name, version, filename, plugin, module, commit_id, sha256, sha1, sha512, size, storage_key, source)
     VALUES ($1, 'python', $2, $3, $4, $5, $6, $7, decode(repeat('11', 32), 'hex'), decode(repeat('22', 20), 'hex'), decode(repeat('33', 64), 'hex'), 1, 'k', 'generated')`,
    [c.org.id, name, version, `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`, plugin, c.module, c.id]);
};
const queued = async () => (await pool.query<{ commit_id: string }>(`SELECT payload->>'commit_id' AS commit_id FROM jobs WHERE kind = 'sdk_build' AND done_at IS NULL ORDER BY id`)).rows.map((r) => r.commit_id);

test('a commit with every set is left alone; one missing a set is queued once, for just that set', { skip }, async () => {
  assert.deepEqual(SETS.map((s) => s.id), ['current', 'protobuf6']);
  const [current, protobuf6] = SETS;
  const done = await commit('done');
  for (const set of SETS) await stored(done, set, 'protocolbuffers/python');
  const old = await commit('old'); // pushed before the protobuf-6 set existed
  await stored(old, current!, 'protocolbuffers/python');
  await stored(old, current!, 'grpc/python');
  const fresh = await commit('fresh'); // its build never ran
  const grpcOnly = await commit('grpc-only'); // a gRPC package isn't the marker: the set still counts as missing
  await stored(grpcOnly, protobuf6!, 'grpc/python');

  assert.deepEqual((await missingSets(done.id)).map((s) => s.id), []);
  assert.deepEqual((await missingSets(old.id)).map((s) => s.id), ['protobuf6']);
  assert.deepEqual((await missingSets(fresh.id)).map((s) => s.id), ['current', 'protobuf6']);
  assert.deepEqual((await missingSets(grpcOnly.id)).map((s) => s.id), ['current', 'protobuf6']);

  assert.equal(await queueMissingSdks(), 3);
  assert.deepEqual((await queued()).sort(), [old.id, fresh.id, grpcOnly.id].sort());
  assert.equal(await queueMissingSdks(), 0, 'a commit already queued is not queued again');
  await pool.query(`UPDATE jobs SET done_at = now()`);
  await stored(old, protobuf6!, 'protocolbuffers/python');
  assert.equal(await queueMissingSdks(), 2, 'once a set is stored the commit is complete; the others are queued again');
  assert.ok(!(await queued()).includes(old.id));
});
