// SDK packages: built by the worker for each new commit, stored in the app's bucket, and served by the Python index
// (/gen/python, PEP 503) and the npm registry (/gen/npm/v1) at the same paths buf.build uses, so a consumer changes only
// the host. Every request needs a registry token: Basic (pip, uv: any user name, the token as password) or Bearer (npm,
// yarn's npmAuthToken). Downloads redirect to a signed storage URL that lasts 5 minutes.
import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { Env } from '../auth.ts';
import { pool, tx } from '../db.ts';
import type { Job } from '../jobs.ts';
import { log } from '../log.ts';
import * as storage from '../storage.ts';
import { commitFiles } from './blobs.ts';
import { ConnectError } from './connect.ts';
import { build, npmName, untar, unzip, versionPrefix, type Built, type Target } from './packages.ts';
import { caller, type Caller } from './tokens.ts';
import { generate, SETS, type SdkSet } from './toolchain.ts';
import { tokenRefused } from './suspend.ts';

const digest = (alg: string, b: Buffer) => createHash(alg).update(b).digest();
const storageKey = (b: Built) => `sdk/${b.registry}/${b.name.replace('/', '__')}/${b.filename}`;

// A stored package is never replaced: consumers' lockfiles hold its hashes, so the same name and version must always be
// the same bytes. A package that's already there (a re-run job, a backfill, a copy of a version we built) is left as
// it is, its file included. Savers of one name and version take turns (a lock held by the transaction, so it ends with
// it, a lost connection included): two at once (the web's run and the worker's after a lease ran out, two copies) can't
// both find it missing and leave the file from one beside the row from the other. Returns whether this call stored it.
export async function save(orgId: string, b: Built, plugin: string, module: string, commitId: string | null, source: 'generated' | 'copied'): Promise<boolean> {
  return tx(async (db) => {
    // The upload can take a while: a connection lost meanwhile fails this save instead of the process.
    const lost = (e: Error) => log.warn('database connection lost while saving a package', { error: e.message });
    db.on('error', lost);
    try {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`sdk-package:${orgId}:${b.registry}:${b.name}:${b.version}`]);
      const there = await db.query('SELECT 1 FROM sdk_packages WHERE org_id = $1 AND registry = $2 AND name = $3 AND version = $4', [orgId, b.registry, b.name, b.version]);
      if (there.rowCount) return false;
      await storage.put(storageKey(b), b.body, b.registry === 'python' ? 'application/zip' : 'application/gzip');
      const { rowCount } = await db.query(
        `INSERT INTO sdk_packages (org_id, registry, name, version, filename, plugin, module, commit_id, sha256, sha1, sha512, size, storage_key, requires_python, manifest, source)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (org_id, registry, name, version) DO NOTHING`,
        [orgId, b.registry, b.name, b.version, b.filename, plugin, module, commitId, digest('sha256', b.body), digest('sha1', b.body), digest('sha512', b.body),
          b.body.length, storageKey(b), b.requiresPython ?? null, b.manifest ? JSON.stringify(b.manifest) : null, source]);
      return Boolean(rowCount);
    } finally {
      db.off('error', lost);
    }
  });
}

// A commit has a set when it has that set's Python package (every set builds protocolbuffers/python, and every module
// with a .proto file gets one). buildSdks saves it last of its set, so a build that fails part way leaves the set
// missing and its next run fills in the rest. The backfill query below asks the same question in SQL.
const MARKER = 'protocolbuffers/python' as const;
const setMarker = (set: SdkSet) => versionPrefix(set, MARKER);
// The order a set's packages are saved in: the marker last, so only a set whose every package is stored counts as built.
export const markerLast = <T extends { plugin: string }>(built: T[]) => [...built].sort((x, y) => Number(x.plugin === MARKER) - Number(y.plugin === MARKER));
export async function missingSets(commitId: string): Promise<SdkSet[]> {
  const { rows } = await pool.query<{ version: string }>(`SELECT version FROM sdk_packages WHERE commit_id = $1 AND plugin = $2`, [commitId, MARKER]);
  return SETS.filter((set) => !rows.some((r) => r.version.startsWith(setMarker(set))));
}

// The worker's job: every plugin set's packages for one commit, building only the sets the commit doesn't have yet (a new
// commit has none; one pushed before a set existed gets just that set). Safe to run twice: nothing stored is replaced.
export async function buildSdks(job: Job) {
  const commitId = String((job.payload as { commit_id?: unknown }).commit_id ?? '');
  const { rows } = await pool.query<{ id: string; org_id: string; org: string; module: string; created_at: Date }>(
    `SELECT c.id, c.org_id, o.name AS org, m.name AS module, c.created_at FROM commits c
       JOIN modules m ON m.id = c.module_id JOIN orgs o ON o.id = c.org_id WHERE c.id = $1`, [commitId]);
  const c = rows[0];
  if (!c) return; // nothing to build for a commit that isn't there
  const sets = await missingSets(c.id);
  if (!sets.length) return;
  const deps = (await pool.query<{ id: string; module: string; created_at: Date }>(
    `SELECT d.id, m.name AS module, d.created_at FROM commit_deps cd JOIN commits d ON d.id = cd.dep_commit_id
       JOIN modules m ON m.id = d.module_id WHERE cd.commit_id = $1 ORDER BY m.name`, [commitId])).rows;
  const own = await commitFiles(c.id);
  const depFilesByModule = await Promise.all(deps.map(async (d) => ({ module: d.module, files: await commitFiles(d.id) })));
  const rewrites = depFilesByModule.flatMap((d) => d.files.filter((f) => f.path.endsWith('.proto'))
    .map((f) => ({ proto: f.path, pkg: npmName(c.org, d.module, 'bufbuild/es') })));
  const target: Target = {
    owner: c.org, module: c.module, commitId: c.id, createdAt: c.created_at, host: new URL(process.env.AGENTCLOUD_APP_URL ?? 'https://localhost').host,
    deps: deps.map((d) => ({ module: d.module, commitId: d.id, createdAt: d.created_at })),
  };
  for (const set of sets) {
    const generated = await generate(own, depFilesByModule.flatMap((d) => d.files), set, rewrites);
    const built = markerLast(build(target, generated, set));
    const stored: string[] = [];
    for (const b of built) if (await save(c.org_id, b, b.plugin, c.module, c.id, 'generated')) stored.push(`${b.name}@${b.version}`);
    log.info('built sdk packages', { commit: c.id, module: c.module, set: set.id, packages: stored });
  }
}

// --- serving ---------------------------------------------------------------------------------------------------------

const escape = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const normalize = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-'); // PEP 503

async function who(c: Context): Promise<Caller | Response> {
  try {
    return await caller(c, 'read');
  } catch (e) {
    const status = e instanceof ConnectError && e.code === 'permission_denied' ? 403 : 401;
    c.header('WWW-Authenticate', 'Basic realm="bsr", charset="UTF-8"');
    return c.json({ error: { code: status === 401 ? 'unauthorized' : 'forbidden', message: (e as Error).message } }, status);
  }
}

async function download(c: Context, who_: Caller, registry: 'python' | 'npm', name: string, filename: string) {
  const { rows } = await pool.query<{ storage_key: string; sha512: Buffer }>(
    'SELECT storage_key, sha512 FROM sdk_packages WHERE org_id = $1 AND registry = $2 AND name = $3 AND filename = $4', [who_.orgId, registry, name, filename]);
  if (!rows[0]) return c.json({ error: { code: 'not_found', message: 'No such package file.' } }, 404);
  // yarn doesn't follow a redirect for a tarball (it stores the empty 302 as an empty package), so npm tarballs are
  // served from here; they're small. pip and uv follow the redirect to the signed storage URL.
  if (registry === 'npm') {
    const body = await storage.get(rows[0].storage_key);
    if (!body) return c.json({ error: { code: 'not_found', message: 'No such package file.' } }, 404);
    return c.body(new Uint8Array(body), 200, { 'content-type': 'application/octet-stream', 'cache-control': 'private, max-age=31536000, immutable' });
  }
  const signed = await storage.signDownload(rows[0].storage_key, () => true);
  if (!signed.ok) return c.json({ error: signed.error }, signed.status);
  return c.redirect(signed.url, 302);
}

export function sdkRoutes(app: Hono<Env>) {
  const base = (c: Context) => process.env.AGENTCLOUD_APP_URL?.replace(/\/+$/, '') ?? `https://${c.req.header('host')}`;

  // PEP 503: /gen/python/<project>/ lists every file, with its SHA-256 for pip and uv to check.
  app.get('/gen/python/:project{[^/]+}/', async (c) => {
    const w = await who(c); if (w instanceof Response) return w;
    const project = normalize(c.req.param('project'));
    const { rows } = await pool.query<{ name: string; filename: string; sha256: Buffer; requires_python: string | null }>(
      `SELECT name, filename, sha256, requires_python FROM sdk_packages WHERE org_id = $1 AND registry = 'python' AND name = $2 ORDER BY created_at, filename`,
      [w.orgId, project]);
    if (!rows.length) return c.text('Not Found', 404);
    // Filenames are [A-Za-z0-9._+-] (a column check), linked as they are: agent.cloud's edge treats any %-encoded path
    // as not public (EDGE-16), and a '+' encoded as %2B would be refused before it reaches the app.
    const links = rows.map((r) => `<a href="${base(c)}/gen/python/${escape(r.name)}/${escape(r.filename)}#sha256=${r.sha256.toString('hex')}"${r.requires_python ? ` data-requires-python="${escape(r.requires_python)}"` : ''}>${escape(r.filename)}</a><br>`);
    return c.html(`<!DOCTYPE html>\n<html><head><meta name="pypi:repository-version" content="1.0"><title>Links for ${escape(project)}</title></head><body><h1>Links for ${escape(project)}</h1>\n${links.join('\n')}\n</body></html>\n`);
  });
  app.get('/gen/python/:project{[^/]+}', (c) => c.redirect(`${base(c)}/gen/python/${encodeURIComponent(c.req.param('project'))}/`, 301));
  app.get('/gen/python/:project{[^/]+}/:file{[^/]+}', async (c) => {
    const w = await who(c); if (w instanceof Response) return w;
    return download(c, w, 'python', normalize(c.req.param('project')), decodeURIComponent(c.req.param('file')));
  });

  // npm: the packument (/gen/npm/v1/@buf%2f<name>, or @buf/<name>) and its tarballs (/gen/npm/v1/@buf/<name>/-/<file>).
  const packument = async (c: Context, scoped: string) => {
    const w = await who(c); if (w instanceof Response) return w;
    const { rows } = await pool.query<{ version: string; filename: string; manifest: { dependencies?: Record<string, string>; peerDependencies?: Record<string, string> } | null; sha1: Buffer; sha512: Buffer; created_at: Date; commit_id: string | null }>(
      `SELECT version, filename, manifest, sha1, sha512, created_at, commit_id FROM sdk_packages
        WHERE org_id = $1 AND registry = 'npm' AND name = $2 ORDER BY created_at, version`, [w.orgId, scoped]);
    if (!rows.length) return c.json({ error: 'Not found' }, 404);
    const labels = (await pool.query<{ label: string; version: string }>(
      `SELECT l.name AS label, p.version FROM labels l JOIN sdk_packages p ON p.commit_id = l.commit_id
        WHERE p.org_id = $1 AND p.registry = 'npm' AND p.name = $2`, [w.orgId, scoped])).rows;
    const versions = Object.fromEntries(rows.map((r) => [r.version, {
      name: scoped, version: r.version,
      dist: { tarball: `${base(c)}/gen/npm/v1/${scoped}/-/${r.filename}`, shasum: r.sha1.toString('hex'), integrity: `sha512-${r.sha512.toString('base64')}` },
      ...(r.manifest?.dependencies ? { dependencies: r.manifest.dependencies } : {}),
      ...(r.manifest?.peerDependencies ? { peerDependencies: r.manifest.peerDependencies } : {}),
    }]));
    const tags: Record<string, string> = {};
    for (const r of rows) if (r.commit_id) tags[`commit-${r.commit_id.replaceAll('-', '')}`] = r.version;
    for (const l of labels) tags[`label-${l.label}`] = l.version;
    tags.latest = tags['label-main'] ?? rows[rows.length - 1]!.version;
    return c.json({ name: scoped, 'dist-tags': tags, versions, time: Object.fromEntries(rows.map((r) => [r.version, r.created_at.toISOString()])) });
  };
  app.get('/gen/npm/v1/:scoped{@buf%2[fF][^/]+}', (c) => packument(c, decodeURIComponent(c.req.param('scoped'))));
  app.get('/gen/npm/v1/@buf/:name{[^/]+}', (c) => packument(c, `@buf/${c.req.param('name')}`));
  app.get('/gen/npm/v1/@buf/:name{[^/]+}/-/:file{[^/]+}', async (c) => {
    const w = await who(c); if (w instanceof Response) return w;
    return download(c, w, 'npm', `@buf/${c.req.param('name')}`, c.req.param('file'));
  });
  // yarn builds the tarball URL itself, with the scope encoded: /gen/npm/v1/@buf%2f<name>/-/<file>.
  app.get('/gen/npm/v1/:scoped{@buf%2[fF][^/]+}/-/:file{[^/]+}', async (c) => {
    const w = await who(c); if (w instanceof Response) return w;
    return download(c, w, 'npm', decodeURIComponent(c.req.param('scoped')), c.req.param('file'));
  });

  // Copying a version from buf.build, byte for byte (scripts/copy-from-bsr.ts): admin tokens only. The body is the file;
  // its name, version and dependencies are read from the file itself.
  app.put('/gen/copy/:registry{python|npm}/:file{[^/]+}', async (c) => {
    let w: Caller;
    try { w = await caller(c, 'admin'); } catch (e) { return tokenRefused(c, e); }
    const body = Buffer.from(await c.req.arrayBuffer());
    if (!body.length || body.length > 64 * 1024 * 1024) return c.json({ error: { code: 'invalid', message: 'Send the package file as the body (at most 64 MB).' } }, 400);
    const file = c.req.param('file');
    try {
      const b = c.req.param('registry') === 'python' ? fromWheel(file, body) : fromTarball(file, body);
      await save(w.orgId, b.built, b.plugin, b.module, null, 'copied');
      return c.json({ name: b.built.name, version: b.built.version }, 201);
    } catch (e) {
      return c.json({ error: { code: 'invalid', message: (e as Error).message } }, 400);
    }
  });

  // Anything else under /gen is a 404, never the web app's page: a package manager would take that HTML for a package.
  app.all('/gen/*', (c) => c.json({ error: { code: 'not_found', message: 'No such package path.' } }, 404));
}

// What a wheel from buf.build is, read from its own METADATA.
function fromWheel(filename: string, body: Buffer) {
  const meta = unzip(body).find((e) => /\.dist-info\/METADATA$/.test(e.path));
  if (!meta) throw new Error('not a wheel: no METADATA');
  const text = meta.data.toString('utf8');
  const field = (k: string) => text.match(new RegExp(`^${k}: (.+)$`, 'm'))?.[1]?.trim();
  const name = field('Name'), version = field('Version');
  if (!name || !version) throw new Error('METADATA has no Name or Version');
  const want = `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`;
  if (filename !== want) throw new Error(`file name should be ${want}`);
  const plugin = field('Summary')?.match(/with the plugin (\S+)\.$/)?.[1] ?? '';
  const module = field('Summary')?.match(/protobuf module [^/]+\/(\S+) when/)?.[1] ?? '';
  return { built: { registry: 'python' as const, name, version, filename, body, requiresPython: field('Requires-Python') }, plugin, module };
}

function fromTarball(filename: string, body: Buffer) {
  const pkg = untar(body).find((e) => e.path === 'package/package.json');
  if (!pkg) throw new Error('not an npm package: no package/package.json');
  const j = JSON.parse(pkg.data.toString('utf8')) as { name?: string; version?: string; description?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };
  if (!j.name?.startsWith('@buf/') || !j.version) throw new Error('package.json has no @buf/ name or version');
  const want = `${j.name.split('/')[1]}-${j.version}.tgz`;
  if (filename !== want) throw new Error(`file name should be ${want}`);
  const plugin = j.description?.match(/with the plugin [^/]+\/(\S+?):v/)?.[1] ?? '';
  const module = j.description?.match(/protobuf module [^/]+\/[^/]+\/([^:]+):/)?.[1] ?? '';
  return { built: { registry: 'npm' as const, name: j.name, version: j.version, filename, body, manifest: { name: j.name, version: j.version, dependencies: j.dependencies, peerDependencies: j.peerDependencies } }, plugin, module };
}

// Commits missing a plugin set's packages (pushed before SDK builds or that set existed, or whose build never ran): queue
// them once (on worker start; never in a rehearsal). The job builds only the missing sets.
export async function queueMissingSdks(): Promise<number> {
  const { rowCount } = await pool.query(
    `INSERT INTO jobs (kind, payload)
     SELECT 'sdk_build', jsonb_build_object('commit_id', c.id) FROM commits c
      WHERE EXISTS (SELECT 1 FROM unnest($2::text[]) AS m(prefix)
                     WHERE NOT EXISTS (SELECT 1 FROM sdk_packages p WHERE p.commit_id = c.id AND p.plugin = $1 AND starts_with(p.version, m.prefix)))
        AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'sdk_build' AND j.payload->>'commit_id' = c.id::text AND j.done_at IS NULL)`,
    [MARKER, SETS.map(setMarker)]);
  if (rowCount) log.info('queued sdk builds for commits missing a plugin set', { commits: rowCount });
  return rowCount ?? 0;
}
