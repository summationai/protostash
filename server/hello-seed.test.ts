// First starts against throwaway Postgres databases, as in owner.test.ts, with the real web entrypoint.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, test, type TestContext } from 'node:test';
import pg from 'pg';
import { parse } from 'smol-toml';
import { appCopy, database, npmBuild, ok, session, start } from './test/built.ts';

const first = database('bsr_hello');
const skip = !first && 'no local Postgres (createdb failed)';
const copy = appCopy('protostash-hello');
after(copy.remove);
if (first) ok(npmBuild(copy.dir), 'npm run build');
const proto = 'greet/v1/greet.proto';
const example = (path: string) => readFileSync(new URL(`../examples/hello-world/${path}`, import.meta.url));
const web = (db: NonNullable<typeof first>, env: NodeJS.ProcessEnv = {}) => start(copy.dir, 'server/main.ts', db.url, env);
const localWeb = (db: NonNullable<typeof first>) => start(copy.dir, 'server/dev.ts', db.url);
const sql = async (db: NonNullable<typeof first>, query: string) => {
  const p = new pg.Client({ connectionString: db.url });
  await p.connect();
  try { return (await p.query(query)).rows; } finally { await p.end(); }
};
const modules = (db: NonNullable<typeof first>) => sql(db, `SELECT o.name AS owner, m.name, m.id,
  (SELECT count(*)::int FROM commits WHERE module_id = m.id) AS commits FROM modules m JOIN orgs o ON o.id = m.org_id ORDER BY m.name`);

test('first start lists the example under the app owner, with one commit, normal audit events and SDK job', { skip }, async (t) => {
  const db = first!;
  const app = await web(db);
  t.after(app.stop);
  const cookie = session(db, 'owner');
  const get = (path: string) => fetch(app.base + path, { headers: { cookie }, signal: AbortSignal.timeout(5000) });
  const listing = await get('/api/modules');
  assert.equal(listing.status, 200);
  const { modules: list } = await listing.json();
  assert.deepEqual(list.map(({ name, commits, files }: { name: string; commits: number; files: number }) => ({ name, commits, files })),
    [{ name: 'hello', commits: 1, files: 1 }]);
  assert.deepEqual((await modules(db)).map(({ owner, name, commits }) => ({ owner, name, commits })), [{ owner: 'protostash-registry', name: 'hello', commits: 1 }]);
  const raw = await get(`/api/modules/hello/commits/main/raw/${proto}`);
  assert.equal(raw.status, 200);
  assert.deepEqual(Buffer.from(await raw.arrayBuffer()), example(proto));

  const [{ id, b5 }] = await sql(db, 'SELECT id, b5 FROM commits');
  assert.deepEqual(await sql(db, 'SELECT action, target, actor, token_id FROM audit_events ORDER BY id'), [
    { action: 'module.created', target: 'hello', actor: null, token_id: null },
    { action: 'commit.pushed', target: `hello:${id}`, actor: null, token_id: null },
  ]);
  assert.deepEqual(await sql(db, 'SELECT kind, payload FROM jobs'), [{ kind: 'sdk_build', payload: { commit_id: id } }]);

  const tokenResponse = await fetch(app.base + '/api/tokens', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'seed test', scope: 'write' }), signal: AbortSignal.timeout(5000) });
  assert.equal(tokenResponse.status, 201);
  const { token } = await tokenResponse.json();
  const rpc = (method: string, body: object, authorization = token) => fetch(`${app.base}/buf.registry.module.v1.${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${authorization}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const resource = { name: { owner: 'protostash-registry', module: 'hello' } };
  const commitReply = await rpc('CommitService/GetCommits', { resourceRefs: [resource] });
  assert.equal(commitReply.status, 200);
  const { commits: [commit] } = await commitReply.json();
  assert.equal(commit.id, id.replaceAll('-', ''));
  assert.equal(commit.digest.value, b5.toString('base64'));
  const graphReply = await rpc('GraphService/GetGraph', { resourceRefs: [resource] });
  assert.equal(graphReply.status, 200);
  assert.deepEqual((await graphReply.json()).graph.commits, [commit]);
  const download = await rpc('DownloadService/Download', { values: [{ resourceRef: { id: commit.id } }] });
  assert.equal(download.status, 200);
  const { contents: [content] } = await download.json();
  assert.deepEqual(content.files.map(({ path, content }: { path: string; content: string }) => ({ path, content: Buffer.from(content, 'base64') })),
    ['README.md', proto].map((path) => ({ path, content: example(path) })));
  assert.equal((await rpc('CommitService/GetCommits', { resourceRefs: [{ name: { ...resource.name, owner: 'other' } }] })).status, 404);
  assert.equal((await rpc('DownloadService/Download', { values: [{ resourceRef: resource }] }, 'sbr_unknown')).status, 401);

  const upload = await rpc('UploadService/Upload', { contents: [{ moduleRef: resource, files: content.files }] });
  assert.equal(upload.status, 200);
  assert.equal((await upload.json()).commits[0].id, commit.id, 'pushing unchanged example content reuses the seed commit');
  assert.deepEqual(await sql(db, 'SELECT id FROM commits'), [{ id }]);
  assert.deepEqual(await sql(db, 'SELECT kind, payload FROM jobs'), [{ kind: 'sdk_build', payload: { commit_id: id } }]);
});

test('a second start is a no-op; an explicit later owner rename keeps the same module and commit', { skip }, async () => {
  const db = database('bsr_hello_restart')!;
  await (await web(db, { REGISTRY_OWNER: 'acme' })).stop();
  const before = await modules(db);
  assert.equal(before.length, 1);
  assert.equal(before[0]!.owner, 'acme');
  await (await web(db)).stop();
  assert.deepEqual(await modules(db), before);
  assert.deepEqual(await sql(db, 'SELECT count(*)::int AS jobs FROM jobs'), [{ jobs: 1 }]);
  await (await web(db, { REGISTRY_OWNER: 'acme-new' })).stop();
  assert.deepEqual(await modules(db), [{ ...before[0], owner: 'acme-new' }]);
});

test('a registry with a module is not seeded', { skip }, async () => {
  const db = database('bsr_hello_existing')!;
  db.psql("INSERT INTO modules (org_id, name) SELECT id, 'common' FROM orgs");
  const before = await modules(db);
  await (await web(db)).stop();
  assert.deepEqual(await modules(db), before);
  assert.deepEqual(await sql(db, 'SELECT * FROM jobs'), []);
});

test('a removed sample is never re-created, even after audit retention', { skip }, async () => {
  const db = database('bsr_hello_removed')!;
  await (await web(db)).stop();
  assert.equal((await modules(db)).length, 1);
  db.psql('DELETE FROM labels; DELETE FROM commits; DELETE FROM modules; DELETE FROM audit_events; DELETE FROM jobs');
  await (await web(db)).stop();
  assert.deepEqual(await modules(db), []);
});

test('simultaneous starts leave one module, commit, and SDK job', { skip }, async () => {
  const db = database('bsr_hello_race')!;
  const both = await Promise.allSettled([web(db), localWeb(db)]);
  try {
    for (const started of both) if (started.status === 'rejected') throw started.reason;
    assert.deepEqual((await modules(db)).map(({ name, commits }) => ({ name, commits })), [{ name: 'hello', commits: 1 }]);
    assert.deepEqual(await sql(db, 'SELECT kind FROM jobs'), [{ kind: 'sdk_build' }]);
  } finally {
    await Promise.all(both.map((started) => started.status === 'fulfilled' && started.value.stop()));
  }
});

async function unavailableBucket(t: TestContext, mode: 'refused' | 'stalled') {
  const server = createServer((req, res) => {
    assert.equal(req.method, 'PUT');
    req.resume();
    if (mode === 'refused') res.writeHead(403, { 'Content-Type': 'application/xml' })
      .end('<Error><Code>AccessDenied</Code><Message>test bucket refuses writes</Message></Error>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { AGC_STORAGE_ENDPOINT: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

const manifest = readFileSync(new URL('../agentcloud.toml', import.meta.url), 'utf8');
const startupInvariant = (parse(manifest) as { check: { invariant: { name: string; sql: string }[] } })
  .check.invariant.find((check) => check.name === 'a fresh registry has a module after startup')!.sql;

async function assertDeferred(db: NonNullable<typeof first>, stderr: string, cause: RegExp) {
  const warnings = stderr.split('\n').filter((line) => line.includes('"msg":"hello seed deferred"'));
  assert.equal(warnings.length, 1, stderr);
  assert.match(JSON.parse(warnings[0]!).error, cause);
  for (const table of ['modules', 'commits', 'commit_files', 'labels', 'audit_events', 'jobs']) {
    assert.deepEqual(await sql(db, `SELECT * FROM ${table}`), [], `${table} must be empty after deferral`);
  }
  assert.deepEqual(await sql(db, startupInvariant), [], 'the declared invariant allows an actual deferral');
}

test('web and worker start despite a refused seed write; the next healthy start seeds once', { skip }, async (t) => {
  const db = database('bsr_hello_refused')!;
  assert.equal((await sql(db, startupInvariant)).length, 1, 'the declared invariant rejects an unexplained fresh empty registry');
  const storage = await unavailableBucket(t, 'refused');
  const app = await web(db, storage);
  t.after(app.stop);
  await assertDeferred(db, app.stderr(), /test bucket refuses writes/);
  const listing = await fetch(app.base + '/api/modules', { headers: { cookie: session(db, 'owner') }, signal: AbortSignal.timeout(5000) });
  assert.equal(listing.status, 200);
  assert.deepEqual((await listing.json()).modules, []);
  await app.stop();

  const worker = await start(copy.dir, 'server/worker.ts', db.url, { ...storage, AGC_EMAIL_URL: 'http://127.0.0.1:9',
    AGC_EMAIL_TOKEN: 'test-token-not-a-secret', AGC_RUN: 'rehearsal' });
  t.after(worker.stop);
  await assertDeferred(db, worker.stderr(), /test bucket refuses writes/);
  await worker.stop();

  await (await web(db)).stop();
  assert.deepEqual((await modules(db)).map(({ name, commits }) => ({ name, commits })), [{ name: 'hello', commits: 1 }]);
  assert.deepEqual(await sql(db, 'SELECT kind FROM jobs'), [{ kind: 'sdk_build' }]);
  assert.deepEqual(await sql(db, startupInvariant), []);
});

test('web starts even when seed writes never answer', { skip }, async (t) => {
  const db = database('bsr_hello_timeout')!;
  const app = await web(db, await unavailableBucket(t, 'stalled'));
  t.after(app.stop);
  await assertDeferred(db, app.stderr(), /timeout/);
});

for (const mode of ['read', 'all']) test(`a suspended (${mode}) start defers seeding until normal startup`, { skip }, async () => {
  const db = database('bsr_hello_suspended')!;
  await (await web(db, { REGISTRY_SUSPENDED: mode })).stop();
  assert.deepEqual(await modules(db), []);
  assert.deepEqual(await sql(db, 'SELECT * FROM audit_events'), []);
  assert.deepEqual(await sql(db, 'SELECT * FROM jobs'), []);
  await (await web(db)).stop();
  assert.deepEqual((await modules(db)).map(({ name, commits }) => ({ name, commits })), [{ name: 'hello', commits: 1 }]);
});
