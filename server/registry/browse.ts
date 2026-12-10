// The browse pages' API, for signed-in owners and members of the organization:
//   GET /api/modules/:module                         the module, its labels, its latest commits, its packages at main
//   GET /api/modules/:module/commits/:ref            one commit (by id, or a label such as main): files, deps, packages
//   GET /api/modules/:module/commits/:ref/raw/:path  a file's text
// A commit ref is a commit id (32 hex characters, as the buf CLI prints it) or a label name.
import type { Context, Hono } from 'hono';
import type { Env } from '../auth.ts';
import { pool } from '../db.ts';
import { exclude } from '../mcp/index.ts';
import { getBlob } from './blobs.ts';
import { member } from './member.ts';
import { versionPrefix } from './packages.ts';
import { theOrg } from './tokens.ts';
import { CURRENT, SETS, type Plugin, type SdkSet } from './toolchain.ts';

const nf = (c: Context, message: string) => c.json({ error: { code: 'not_found', message } }, 404);
const dashless = (id: string) => id.replaceAll('-', '');

type PkgRow = { registry: string; name: string; version: string; plugin: string };
const runtimeLabel = (set: SdkSet) => `protobuf ${set.runtime.protobuf.split('.')[0]}`;
const nextMinor = (version: string) => {
  const [major, minor] = version.split('.');
  return `${major}.${Number(minor) + 1}`;
};
export const tagPackage = (p: PkgRow) => {
  const set = SETS.find((s) => Object.hasOwn(s.plugins, p.plugin) && p.version.startsWith(versionPrefix(s, p.plugin as Plugin))) ?? null;
  return { ...p, set: set?.id ?? null, runtime: set && p.registry === 'python' ? runtimeLabel(set) : null };
};
const sdkSets = () => SETS.map((s) => ({
  id: s.id,
  current: s.id === CURRENT.id,
  runtime: runtimeLabel(s),
  grpc_python_lt: s.plugins['grpc/python'] ? `<${nextMinor(s.plugins['grpc/python'].version)}` : null,
}));

type ModuleRow = { id: string; name: string; description: string; default_label: string; created_at: Date };
// The org is read as its one row (theOrg), never by name: a mirror masks names.
async function moduleOf(name: string): Promise<ModuleRow | null> {
  const { rows } = await pool.query<ModuleRow>(
    'SELECT m.id, m.name, m.description, m.default_label, m.created_at FROM modules m WHERE m.org_id = $1 AND m.name = $2', [(await theOrg()).id, name]);
  return rows[0] ?? null;
}

// A commit id (dashless or dashed) or a label name, within one module.
async function commitOf(moduleId: string, ref: string): Promise<{ id: string; created_at: Date; source_control_url: string; b5: Buffer; created_by: string | null } | null> {
  const hex = ref.replaceAll('-', '').toLowerCase();
  const byId = /^[0-9a-f]{32}$/.test(hex);
  const { rows } = await pool.query(
    byId
      ? `SELECT c.id, c.created_at, c.source_control_url, c.b5, u.email AS created_by FROM commits c LEFT JOIN users u ON u.id = c.created_by
          WHERE c.module_id = $1 AND c.id = $2::uuid`
      : `SELECT c.id, c.created_at, c.source_control_url, c.b5, u.email AS created_by FROM labels l JOIN commits c ON c.id = l.commit_id
          LEFT JOIN users u ON u.id = c.created_by WHERE l.module_id = $1 AND l.name = $2`,
    [moduleId, byId ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}` : ref]);
  return rows[0] ?? null;
}

async function packagesOf(commitId: string) {
  const { rows } = await pool.query<PkgRow>(
    `SELECT registry, name, version, plugin FROM sdk_packages WHERE commit_id = $1 ORDER BY registry DESC, plugin, version DESC`, [commitId]);
  return rows.map(tagPackage);
}

export function browseRoutes(app: Hono<Env>) {
  app.get('/api/modules/:module', async (c) => {
    member(c);
    const m = await moduleOf(c.req.param('module'));
    if (!m) return nf(c, 'No such module.');
    const labels = (await pool.query(
      `SELECT l.name, l.commit_id, l.updated_at FROM labels l WHERE l.module_id = $1 ORDER BY (l.name = $2) DESC, l.updated_at DESC`, [m.id, m.default_label])).rows;
    const commits = (await pool.query(
      `SELECT c.id, c.created_at, c.source_control_url, u.email AS created_by,
              (SELECT count(*) FROM commit_files f WHERE f.commit_id = c.id AND f.path LIKE '%.proto')::int AS files,
              ARRAY(SELECT l.name FROM labels l WHERE l.commit_id = c.id ORDER BY l.name) AS labels,
              coalesce((SELECT json_agg(json_build_object('registry', p.registry, 'name', p.name, 'version', p.version, 'plugin', p.plugin) ORDER BY p.registry DESC, p.plugin, p.version DESC)
                          FROM sdk_packages p WHERE p.commit_id = c.id), '[]') AS packages
         FROM commits c LEFT JOIN users u ON u.id = c.created_by WHERE c.module_id = $1 ORDER BY c.created_at DESC LIMIT 200`, [m.id])).rows;
    // Versions copied byte for byte from buf.build (what consumers pinned there); they belong to no commit here.
    const copied = (await pool.query<PkgRow>(
      `SELECT registry, name, version, plugin FROM sdk_packages WHERE org_id = $1 AND commit_id IS NULL AND module = $2
        ORDER BY registry DESC, name, version DESC`, [(await theOrg()).id, m.name])).rows
      // A copy is buf.build's file, not one of our builds, so it gets no set even at a matching plugin version.
      .map((p) => ({ ...p, set: null, runtime: null }));
    const main = labels.find((l) => l.name === m.default_label);
    return c.json({
      org: (await theOrg()).name, module: { name: m.name, description: m.description, default_label: m.default_label, created_at: m.created_at },
      labels: labels.map((l) => ({ ...l, commit_id: dashless(l.commit_id) })),
      commits: commits.map((x) => ({ ...x, id: dashless(x.id), packages: (x.packages as PkgRow[]).map(tagPackage) })),
      packages: main ? await packagesOf(main.commit_id) : [],
      copied,
      sets: sdkSets(),
    });
  });
  exclude('get', '/api/modules/:module', 'the browse page’s data; not an agent tool yet');

  app.get('/api/modules/:module/commits/:ref', async (c) => {
    member(c);
    const m = await moduleOf(c.req.param('module'));
    if (!m) return nf(c, 'No such module.');
    const commit = await commitOf(m.id, c.req.param('ref'));
    if (!commit) return nf(c, 'No such commit or label.');
    const files = (await pool.query<{ path: string }>('SELECT path FROM commit_files WHERE commit_id = $1 ORDER BY path', [commit.id])).rows.map((r) => r.path);
    const deps = (await pool.query(
      `SELECT mm.name AS module, d.dep_commit_id AS commit_id FROM commit_deps d JOIN commits dc ON dc.id = d.dep_commit_id
         JOIN modules mm ON mm.id = dc.module_id WHERE d.commit_id = $1 ORDER BY mm.name`, [commit.id])).rows;
    const labels = (await pool.query<{ name: string }>('SELECT name FROM labels WHERE commit_id = $1 ORDER BY name', [commit.id])).rows.map((r) => r.name);
    return c.json({
      org: (await theOrg()).name, module: m.name,
      commit: { id: dashless(commit.id), created_at: commit.created_at, created_by: commit.created_by, source_control_url: commit.source_control_url,
        digest: `b5:${commit.b5.toString('hex')}`, labels },
      files, deps: deps.map((d) => ({ module: d.module, commit_id: dashless(d.commit_id) })), packages: await packagesOf(commit.id),
    });
  });
  exclude('get', '/api/modules/:module/commits/:ref', 'the browse page’s data; not an agent tool yet');

  app.get('/api/modules/:module/commits/:ref/raw/*', async (c) => {
    member(c);
    const m = await moduleOf(c.req.param('module'));
    if (!m) return nf(c, 'No such module.');
    const commit = await commitOf(m.id, c.req.param('ref'));
    if (!commit) return nf(c, 'No such commit or label.');
    const prefix = `/api/modules/${c.req.param('module')}/commits/${c.req.param('ref')}/raw/`;
    const path = decodeURIComponent(c.req.path.slice(prefix.length));
    const { rows } = await pool.query<{ sha256: Buffer; content: Buffer | null }>('SELECT sha256, content FROM commit_files WHERE commit_id = $1 AND path = $2', [commit.id, path]);
    if (!rows[0]) return nf(c, 'No such file in this commit.');
    const body = rows[0].content ?? (await getBlob(rows[0].sha256));
    return c.body(new Uint8Array(body), 200, { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable' });
  });
  exclude('get', '/api/modules/:module/commits/:ref/raw/*', 'the browse page’s file view; not an agent tool yet');
}
