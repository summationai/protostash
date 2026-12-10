// Plugin sets (registry/toolchain.ts SETS): every commit gets every set's packages, and nothing stored is ever rebuilt.
// The startup backfill queues a commit missing any set, the job's missingSets names just those sets, and a commit that
// has them all is left alone. Runs against a throwaway local Postgres (skipped without one); generating the code needs
// the image's toolchain, which the mirror proof exercises.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, test } from 'node:test';

const db = `bsr_sdk_sets_${process.pid}`;
const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
if (pg) for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
process.env.AGC_AUTH_URL ||= 'http://127.0.0.1:9';
process.env.AGC_AUTH_TOKEN ||= 'test-token-not-a-secret';
const skip = !pg && 'no local Postgres (createdb failed)';

const { pool } = await import('./db.ts');
const { Hono } = await import('hono');
const { browseRoutes } = await import('./registry/browse.ts');
const { markerLast, missingSets, queueMissingSdks, save } = await import('./registry/sdk.ts');
const { SETS } = await import('./registry/toolchain.ts');
const { npmName, npmVersion, pythonName, pythonVersion } = await import('./registry/packages.ts');
type Built = import('./registry/packages.ts').Built;
type Env = import('./auth.ts').Env;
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

test('a set is saved with its Python package last, so a build that stops part way leaves the set missing', () => {
  const plugins = ['protocolbuffers/python', 'protocolbuffers/pyi', 'grpc/python', 'bufbuild/es'].map((plugin) => ({ plugin }));
  assert.deepEqual(markerLast(plugins).map((p) => p.plugin), ['protocolbuffers/pyi', 'grpc/python', 'bufbuild/es', 'protocolbuffers/python']);
});

// Two savers of one name and version at once (the web's run and the worker's after a lease ran out, or two copies) with
// different bytes: one stores, the other leaves it alone, and the file in the bucket is the one the row's hashes name.
test('two saves of one version at once store one package, its file matching its row', { skip }, async (t) => {
  const files = new Map<string, Buffer>();
  let puts = 0;
  const bucket = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (b: Buffer) => parts.push(b));
    req.on('end', () => {
      if (req.method !== 'PUT') { res.writeHead(404).end(); return; }
      const first = puts++ === 0; // the first upload is slow, so without turns the second would find the row missing too
      setTimeout(() => { files.set(decodeURIComponent(req.url!.split('?')[0]!), Buffer.concat(parts)); res.writeHead(200, { ETag: '"x"' }).end(); }, first ? 300 : 0);
    });
  });
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve));
  t.after(() => { bucket.close(); bucket.closeAllConnections(); });
  const saved = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  Object.assign(process.env, { AGC_STORAGE_ENDPOINT: `http://127.0.0.1:${(bucket.address() as { port: number }).port}`, AGC_STORAGE_BUCKET: 'b',
    AGC_STORAGE_REGION: 'auto', AGC_STORAGE_ACCESS_KEY_ID: 'k', AGC_STORAGE_SECRET_ACCESS_KEY: 's' });

  const c = await commit('raced');
  const name = pythonName(c.org.name, c.module, 'protocolbuffers/python'), version = pythonVersion('protocolbuffers/python', c.created_at, c.id);
  const pkg = (body: string): Built => ({ registry: 'python' as const, name, version, filename: `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`, body: Buffer.from(body) });
  const results = await Promise.all([
    save(c.org.id, pkg('first bytes'), 'protocolbuffers/python', c.module, c.id, 'generated'),
    save(c.org.id, pkg('second bytes'), 'protocolbuffers/python', c.module, c.id, 'generated'),
  ]);
  assert.deepEqual(results.sort(), [false, true], 'exactly one save stores it');
  assert.equal(puts, 1, 'the other never uploads');
  const rows = (await pool.query<{ sha256: Buffer; storage_key: string }>('SELECT sha256, storage_key FROM sdk_packages WHERE name = $1 AND version = $2', [name, version])).rows;
  assert.equal(rows.length, 1);
  const file = [...files.entries()].find(([k]) => k.endsWith(rows[0]!.storage_key))?.[1];
  assert.ok(file, 'the file is in the bucket');
  assert.ok(createHash('sha256').update(file).digest().equals(rows[0]!.sha256), "the bucket's file is the one the row's sha256 names");
});

// A save whose upload fails stores nothing and leaves the version free: the next save of it stores the package.
test('a save that fails part way holds nothing back', { skip }, async (t) => {
  let refuse = true;
  const bucket = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (refuse) { refuse = false; res.writeHead(500, { 'Content-Type': 'application/xml' }).end('<Error><Code>InternalError</Code><Message>try again</Message></Error>'); return; }
      res.writeHead(200, { ETag: '"x"' }).end();
    });
  });
  await new Promise<void>((resolve) => bucket.listen(0, '127.0.0.1', resolve));
  t.after(() => { bucket.close(); bucket.closeAllConnections(); });
  const saved = { ...process.env };
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  Object.assign(process.env, { AGC_STORAGE_ENDPOINT: `http://127.0.0.1:${(bucket.address() as { port: number }).port}`, AGC_STORAGE_BUCKET: 'b',
    AGC_STORAGE_REGION: 'auto', AGC_STORAGE_ACCESS_KEY_ID: 'k', AGC_STORAGE_SECRET_ACCESS_KEY: 's', AWS_MAX_ATTEMPTS: '1' });

  const c = await commit('retried');
  const name = pythonName(c.org.name, c.module, 'protocolbuffers/python'), version = pythonVersion('protocolbuffers/python', c.created_at, c.id);
  const pkg: Built = { registry: 'python', name, version, filename: `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`, body: Buffer.from('bytes') };
  await assert.rejects(save(c.org.id, pkg, 'protocolbuffers/python', c.module, c.id, 'generated'));
  assert.equal((await pool.query('SELECT 1 FROM sdk_packages WHERE name = $1', [name])).rowCount, 0, 'nothing stored');
  assert.equal(await save(c.org.id, pkg, 'protocolbuffers/python', c.module, c.id, 'generated'), true, 'the next save stores it');
});

test('browse API tags current, protobuf6 and no-set packages, and sends set pin bounds', { skip }, async () => {
  const [current, protobuf6] = SETS;
  const c = await commit('hello');
  const modId = (await pool.query<{ id: string }>('SELECT id FROM modules WHERE name = $1', ['hello'])).rows[0]!.id;
  await pool.query(`INSERT INTO labels (org_id, module_id, name, commit_id) VALUES ($1, $2, 'main', $3)`, [c.org.id, modId, c.id]);

  // Generated packages for both sets (Python) and current (npm), plus an unmatched version and a copied package at a protobuf6 plugin version.
  for (const set of [current!, protobuf6!]) {
    await stored(c, set, 'protocolbuffers/python');
    await stored(c, set, 'grpc/python');
  }
  const esName = npmName(c.org.name, c.module, 'bufbuild/es'), esVer = npmVersion('bufbuild/es', c.created_at, c.id, current!);
  await pool.query(
    `INSERT INTO sdk_packages (org_id, registry, name, version, filename, plugin, module, commit_id, sha256, sha1, sha512, size, storage_key, source)
     VALUES ($1, 'npm', $2, $3, $4, 'bufbuild/es', $5, $6, decode(repeat('11', 32), 'hex'), decode(repeat('22', 20), 'hex'), decode(repeat('33', 64), 'hex'), 1, 'k', 'generated')`,
    [c.org.id, esName, esVer, `${esName.split('/')[1]}-${esVer}.tgz`, c.module, c.id]);
  const legacyName = pythonName(c.org.name, c.module, 'grpc/python');
  await pool.query(
    `INSERT INTO sdk_packages (org_id, registry, name, version, filename, plugin, module, commit_id, sha256, sha1, sha512, size, storage_key, source)
     VALUES ($1, 'python', $2, '1.70.0.1.20250101000000+fedcba987654', 'legacy.whl', 'grpc/python', $3, $4, decode(repeat('11', 32), 'hex'), decode(repeat('22', 20), 'hex'), decode(repeat('33', 64), 'hex'), 1, 'k', 'generated'),
            ($1, 'python', $2, '1.78.1.1.20250101000000+abcdef012345', 'copied.whl', 'grpc/python', $3, NULL, decode(repeat('11', 32), 'hex'), decode(repeat('22', 20), 'hex'), decode(repeat('33', 64), 'hex'), 1, 'k', 'copied')`,
    [c.org.id, legacyName, c.module, c.id]);

  const app = new Hono<Env>();
  app.use('*', async (ctx, next) => {
    ctx.set('user', { id: '00000000-0000-0000-0000-000000000001', email: 'dev@acme.example', name: 'Dev', role: 'member' });
    await next();
  });
  browseRoutes(app);

  type Tagged = { registry: string; name: string; version: string; plugin: string; set: string | null; runtime: string | null };
  type ModRes = {
    sets: { id: string; current: boolean; runtime: string; grpc_python_lt: string | null }[];
    packages: Tagged[];
    commits: { id: string; packages: Tagged[] }[];
    copied: Tagged[];
  };
  const modRes = await app.request('/api/modules/hello');
  assert.equal(modRes.status, 200);
  const mod = await modRes.json() as ModRes;

  assert.deepEqual(mod.sets, [
    { id: 'current', current: true, runtime: 'protobuf 7', grpc_python_lt: '<1.86' },
    { id: 'protobuf6', current: false, runtime: 'protobuf 6', grpc_python_lt: '<1.79' },
  ]);

  const checkTagged = (pkgs: Tagged[]) => {
    const by = (plugin: string, prefix: string) => pkgs.find((p) => p.plugin === plugin && p.version.startsWith(prefix));
    assert.deepEqual(by('grpc/python', '1.85.2.1.') && { set: by('grpc/python', '1.85.2.1.')!.set, runtime: by('grpc/python', '1.85.2.1.')!.runtime }, { set: 'current', runtime: 'protobuf 7' });
    assert.deepEqual(by('protocolbuffers/python', '36.2.0.1.') && { set: by('protocolbuffers/python', '36.2.0.1.')!.set, runtime: by('protocolbuffers/python', '36.2.0.1.')!.runtime }, { set: 'current', runtime: 'protobuf 7' });
    assert.deepEqual(by('grpc/python', '1.78.1.1.') && { set: by('grpc/python', '1.78.1.1.')!.set, runtime: by('grpc/python', '1.78.1.1.')!.runtime }, { set: 'protobuf6', runtime: 'protobuf 6' });
    assert.deepEqual(by('protocolbuffers/python', '33.5.0.1.') && { set: by('protocolbuffers/python', '33.5.0.1.')!.set, runtime: by('protocolbuffers/python', '33.5.0.1.')!.runtime }, { set: 'protobuf6', runtime: 'protobuf 6' });
    assert.deepEqual(by('bufbuild/es', '2.17.0-') && { set: by('bufbuild/es', '2.17.0-')!.set, runtime: by('bufbuild/es', '2.17.0-')!.runtime }, { set: 'current', runtime: null });
    assert.deepEqual(by('grpc/python', '1.70.0.1.') && { set: by('grpc/python', '1.70.0.1.')!.set, runtime: by('grpc/python', '1.70.0.1.')!.runtime }, { set: null, runtime: null });
  };
  checkTagged(mod.packages);
  checkTagged(mod.commits[0]!.packages);
  assert.equal(mod.copied.length, 1);
  assert.equal(mod.copied[0]!.set, null);
  assert.equal(mod.copied[0]!.runtime, null);

  const commitRes = await app.request('/api/modules/hello/commits/main');
  assert.equal(commitRes.status, 200);
  const commitBody = await commitRes.json() as { packages: Tagged[] };
  checkTagged(commitBody.packages);
});
