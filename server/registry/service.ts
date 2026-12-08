// The Buf registry API calls the stock buf CLI makes to log in and push (buf v1.75.0):
//   buf registry login   buf.alpha.registry.v1alpha1.AuthnService/GetCurrentUser
//   buf registry whoami  buf.registry.owner.v1.UserService/GetCurrentUser
//   buf push             buf.registry.module.v1.ModuleService/GetModules, then UploadService/Upload
//   buf push --create    ModuleService/CreateModules for each module that doesn't exist yet
// Owner lookups (OwnerService, OrganizationService) are here too, for buf commands that resolve an owner by name.
import { create } from '@bufbuild/protobuf';
import { timestampFromDate } from '@bufbuild/protobuf/wkt';
import type { Hono } from 'hono';
import type { PoolClient } from 'pg';
import { pool, tx } from '../db.ts';
import { AuthnService } from '../gen/buf/alpha/registry/v1alpha1/authn_pb.js';
import { UserSchema as AlphaUserSchema } from '../gen/buf/alpha/registry/v1alpha1/user_pb.js';
import { CommitSchema } from '../gen/buf/registry/module/v1/commit_pb.js';
import { CommitService } from '../gen/buf/registry/module/v1/commit_service_pb.js';
import { DigestType } from '../gen/buf/registry/module/v1/digest_pb.js';
import { DownloadService } from '../gen/buf/registry/module/v1/download_service_pb.js';
import { FileType } from '../gen/buf/registry/module/v1/file_pb.js';
import { GraphService } from '../gen/buf/registry/module/v1/graph_service_pb.js';
import { ModuleSchema, ModuleState, ModuleVisibility, type ModuleRef } from '../gen/buf/registry/module/v1/module_pb.js';
import { ModuleService } from '../gen/buf/registry/module/v1/module_service_pb.js';
import type { ResourceRef } from '../gen/buf/registry/module/v1/resource_pb.js';
import { UploadService } from '../gen/buf/registry/module/v1/upload_service_pb.js';
import { OrganizationSchema, OrganizationVerificationStatus, OrganizationVisibility } from '../gen/buf/registry/owner/v1/organization_pb.js';
import { OrganizationService } from '../gen/buf/registry/owner/v1/organization_service_pb.js';
import type { OwnerRef } from '../gen/buf/registry/owner/v1/owner_pb.js';
import { OwnerService } from '../gen/buf/registry/owner/v1/owner_service_pb.js';
import { UserSchema, UserState, UserType } from '../gen/buf/registry/owner/v1/user_pb.js';
import { UserService } from '../gen/buf/registry/owner/v1/user_service_pb.js';
import { runNow } from '../jobs.ts';
import { event } from '../log.ts';
import { ConnectError, serve } from './connect.ts';
import { commitFiles, putBlobs } from './blobs.ts';
import { b5Bytes, b5Digest, moduleFiles, type ModuleFile } from './digest.ts';
import { caller, type Caller } from './tokens.ts';

// The wire carries uuids without dashes (Buf calls them tuuids); Postgres keeps them dashed.
export const dashless = (id: string) => id.replaceAll('-', '');
export function dashed(id: string): string {
  if (!/^[0-9a-f]{32}$/i.test(id)) throw new ConnectError('invalid_argument', `not an id: ${id}`);
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`.toLowerCase();
}

type ModuleRow = { id: string; org_id: string; name: string; description: string; default_label: string; created_at: Date; updated_at: Date };
type CommitRow = { id: string; org_id: string; module_id: string; b5: Buffer; created_by: string | null; source_control_url: string; created_at: Date };
type RegistryOrg = Pick<Caller, 'orgId' | 'orgName'>;
type PushActor = RegistryOrg & { userId: string | null; tokenId: string | null };

const userName = (who: Caller) => who.userEmail?.split('@')[0] ?? `bot-${who.tokenId.slice(0, 8)}`;

function moduleMessage(m: ModuleRow, who: Caller) {
  return create(ModuleSchema, {
    id: dashless(m.id), createTime: timestampFromDate(m.created_at), updateTime: timestampFromDate(m.updated_at),
    name: m.name, ownerId: dashless(m.org_id), visibility: ModuleVisibility.PRIVATE, state: ModuleState.ACTIVE,
    description: m.description, defaultLabelName: m.default_label, url: `${process.env.AGENTCLOUD_APP_URL ?? ''}/${who.orgName}/${m.name}`.replace(/^\//, ''),
  });
}

function commitMessage(c: CommitRow) {
  return create(CommitSchema, {
    id: dashless(c.id), createTime: timestampFromDate(c.created_at), ownerId: dashless(c.org_id), moduleId: dashless(c.module_id),
    digest: { type: DigestType.B5, value: new Uint8Array(c.b5) },
    createdByUserId: c.created_by ? dashless(c.created_by) : '', sourceControlUrl: c.source_control_url,
  });
}

function orgMessage(who: Caller) {
  return create(OrganizationSchema, {
    id: dashless(who.orgId), name: who.orgName, verificationStatus: OrganizationVerificationStatus.UNVERIFIED, visibility: OrganizationVisibility.PRIVATE,
  });
}

// Only the caller's own organization is visible: any other owner is "not found", never "forbidden".
function ownerMatches(ref: OwnerRef | undefined, who: Caller): boolean {
  const v = ref?.value;
  return (v?.case === 'name' && v.value === who.orgName) || (v?.case === 'id' && v.value.toLowerCase() === dashless(who.orgId));
}

async function findModule(db: PoolClient | typeof pool, ref: ModuleRef | undefined, who: RegistryOrg): Promise<ModuleRow> {
  const v = ref?.value;
  let rows: ModuleRow[] = [];
  if (v?.case === 'id') {
    ({ rows } = await db.query<ModuleRow>('SELECT * FROM modules WHERE id = $1 AND org_id = $2', [dashed(v.value), who.orgId]));
  } else if (v?.case === 'name') {
    if (v.value.owner === who.orgName) ({ rows } = await db.query<ModuleRow>('SELECT * FROM modules WHERE org_id = $1 AND name = $2', [who.orgId, v.value.module]));
  } else {
    throw new ConnectError('invalid_argument', 'module_ref is required');
  }
  const m = rows[0];
  if (!m) throw new ConnectError('not_found', `module not found: ${v.case === 'name' ? `${v.value.owner}/${v.value.module}` : v.value}`);
  return m;
}

// A read ref resolves to a commit, a label's commit, or a module's default-label commit, only within this registry.
async function findCommit(ref: ResourceRef | undefined, who: RegistryOrg): Promise<CommitRow> {
  const v = ref?.value;
  let rows: CommitRow[];
  if (v?.case === 'id') {
    ({ rows } = await pool.query<CommitRow>(`SELECT c.* FROM commits c WHERE c.org_id = $1 AND c.id = $2
      UNION ALL SELECT c.* FROM labels l JOIN commits c ON c.id = l.commit_id
        JOIN modules m ON m.id = l.module_id
       WHERE c.org_id = $1 AND (l.id = $2 OR (m.id = $2 AND l.name = m.default_label)) LIMIT 1`, [who.orgId, dashed(v.value)]));
  } else if (v?.case === 'name') {
    if (v.value.owner !== who.orgName) throw new ConnectError('not_found', 'owner not found');
    const name = v.value.child.value || null;
    const id = v.value.child.case === 'ref' && name && /^[0-9a-f]{32}$/i.test(name) ? dashed(name) : null;
    ({ rows } = await pool.query<CommitRow>(`SELECT c.* FROM modules m JOIN commits c ON c.id = $4 AND c.module_id = m.id
       WHERE m.org_id = $1 AND c.org_id = $1 AND m.name = $2
      UNION ALL SELECT c.* FROM modules m JOIN labels l ON l.module_id = m.id AND l.name = coalesce($3, m.default_label)
        JOIN commits c ON c.id = l.commit_id WHERE m.org_id = $1 AND c.org_id = $1 AND m.name = $2 LIMIT 1`, [who.orgId, v.value.module, name, id]));
  } else {
    throw new ConnectError('invalid_argument', 'resource_ref is required');
  }
  if (!rows[0]) throw new ConnectError('not_found', 'commit not found');
  return rows[0];
}

// A module path, as Buf allows it: relative, forward slashes, no "." or ".." parts, no control or %-encoded characters.
const PATH = /^([^/.][^/]?|[^/][^/.]|[^/]{3,})(\/([^/.][^/]?|[^/][^/.]|[^/]{3,}))*$/;
function checkPath(path: string) {
  if (path.length > 4096 || path.includes('\\') || path.includes('%') || /[\u0000-\u001f\u007f]/.test(path) || !PATH.test(path)) {
    throw new ConnectError('invalid_argument', `invalid file path: ${JSON.stringify(path)}`);
  }
}

// The files a .proto file imports. Comments are dropped first so a commented-out import doesn't count.
export function importsOf(content: Uint8Array): string[] {
  const text = new TextDecoder().decode(content).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  return [...text.matchAll(/^\s*import\s+(?:public\s+|weak\s+)?"([^"]+)"\s*;/gm)].map((m) => m[1]!);
}

const WELL_KNOWN = /^google\/protobuf\/[a-z_]+\.proto$/;

export async function upload(db: PoolClient, req: { contents: { moduleRef?: ModuleRef; files: { path: string; content: Uint8Array }[]; scopedLabelRefs: { value: { case?: string; value?: unknown } }[]; sourceControlUrl: string }[]; depCommitIds: string[] }, who: PushActor, writeBlob?: Parameters<typeof putBlobs>[2]) {
  if (!req.contents.length) throw new ConnectError('invalid_argument', 'nothing to upload');
  if (req.contents.length > 100) throw new ConnectError('invalid_argument', 'at most 100 modules per upload');

  // The modules being pushed, and the commits already on this registry they may depend on.
  const modules: ModuleRow[] = [];
  for (const c of req.contents) modules.push(await findModule(db, c.moduleRef, who));
  if (new Set(modules.map((m) => m.id)).size !== modules.length) throw new ConnectError('invalid_argument', 'a module appears twice in one upload');
  const contents = req.contents.map((c, i) => {
    for (const f of c.files) checkPath(f.path);
    const files: ModuleFile[] = moduleFiles(c.files.map((f) => ({ path: f.path, content: f.content })));
    if (!files.some((f) => f.path.endsWith('.proto'))) throw new ConnectError('invalid_argument', `${modules[i]!.name}: no .proto files`);
    if (c.sourceControlUrl && !/^https?:\/\/\S{1,247}$/.test(c.sourceControlUrl)) throw new ConnectError('invalid_argument', 'source_control_url must be an http(s) URL');
    const labels = c.scopedLabelRefs.map((l) => {
      if (l.value.case !== 'name' || typeof l.value.value !== 'string' || !l.value.value || l.value.value.length > 250) throw new ConnectError('invalid_argument', 'labels are referenced by name');
      return l.value.value;
    });
    return { module: modules[i]!, files, labels, sourceControlUrl: c.sourceControlUrl };
  });

  const depIds = [...new Set(req.depCommitIds.map(dashed))];
  const depCommits = new Map<string, { b5: string; files: string[]; deps: string[] }>();
  if (depIds.length) {
    const { rows } = await db.query<{ id: string; b5: Buffer; files: string[]; deps: string[] }>(
      `SELECT c.id, c.b5,
              ARRAY(SELECT path FROM commit_files f WHERE f.commit_id = c.id AND f.path LIKE '%.proto') AS files,
              ARRAY(SELECT dep_commit_id::text FROM commit_deps d WHERE d.commit_id = c.id) AS deps
         FROM commits c WHERE c.id = ANY($1) AND c.org_id = $2`, [depIds, who.orgId]);
    if (rows.length !== depIds.length) throw new ConnectError('not_found', 'a dependency commit was not found');
    for (const r of rows) depCommits.set(r.id, { b5: `b5:${r.b5.toString('hex')}`, files: r.files, deps: r.deps });
  }

  // Which module owns each .proto path; a path in two modules is ambiguous, as Buf refuses it too.
  const owner = new Map<string, string>(); // path -> "c<i>" (a module in this upload) or "d<commit id>"
  const claim = (path: string, who_: string) => {
    const prev = owner.get(path);
    if (prev && prev !== who_) throw new ConnectError('invalid_argument', `${path} is in more than one module`);
    owner.set(path, who_);
  };
  contents.forEach((c, i) => c.files.filter((f) => f.path.endsWith('.proto')).forEach((f) => claim(f.path, `c${i}`)));
  for (const [id, d] of depCommits) d.files.forEach((p) => claim(p, `d${id}`));

  // Direct dependencies from import statements, then every transitive one, as Buf counts them in the digest.
  const direct = contents.map((c, i) => {
    const deps = new Set<string>();
    for (const f of c.files.filter((f) => f.path.endsWith('.proto'))) {
      for (const imp of importsOf(f.content)) {
        const o = owner.get(imp);
        if (!o) {
          if (WELL_KNOWN.test(imp)) continue;
          throw new ConnectError('invalid_argument', `${f.path} imports ${imp}, which is not in this upload or its dependencies`);
        }
        if (o !== `c${i}`) deps.add(o);
      }
    }
    return deps;
  });
  const closure = (start: Set<string>, seen = new Set<string>(), path: string[] = []): Set<string> => {
    for (const d of start) {
      if (seen.has(d)) continue;
      seen.add(d);
      if (d.startsWith('c')) {
        if (path.includes(d)) throw new ConnectError('invalid_argument', 'modules import each other in a cycle');
        closure(direct[Number(d.slice(1))]!, seen, [...path, d]);
      } else {
        for (const t of depCommits.get(d.slice(1))!.deps) seen.add(`d${t}`);
      }
    }
    return seen;
  };
  const allDeps = contents.map((_, i) => closure(direct[i]!, new Set(), [`c${i}`]));
  if (allDeps.some((s, i) => s.has(`c${i}`))) throw new ConnectError('invalid_argument', 'modules import each other in a cycle');

  // Transitive deps that came only through a dependency commit's stored list need their digests too.
  const missing = [...new Set(allDeps.flatMap((s) => [...s]).filter((d) => d.startsWith('d') && !depCommits.has(d.slice(1))).map((d) => d.slice(1)))];
  if (missing.length) {
    const { rows } = await db.query<{ id: string; b5: Buffer }>('SELECT id, b5 FROM commits WHERE id = ANY($1) AND org_id = $2', [missing, who.orgId]);
    for (const r of rows) depCommits.set(r.id, { b5: `b5:${r.b5.toString('hex')}`, files: [], deps: [] });
  }

  // Digests, dependencies first.
  const digests: string[] = [];
  const digestOf = (i: number): string => {
    if (digests[i]) return digests[i]!;
    const deps = [...allDeps[i]!].map((d) => (d.startsWith('c') ? digestOf(Number(d.slice(1))) : depCommits.get(d.slice(1))!.b5));
    return (digests[i] = b5Digest(contents[i]!.files, deps));
  };
  contents.forEach((_, i) => digestOf(i));
  const order = [...contents.keys()].sort((a, b) => allDeps[a]!.size - allDeps[b]!.size); // a dependency always has fewer deps

  // File bytes go to object storage first, content-addressed, so a commit row never names a blob that isn't there.
  const all = await putBlobs(db, contents.flatMap((c) => c.files.map((f) => f.content)), writeBlob);
  let at = 0;
  const hashes = contents.map((c) => all.slice(at, (at += c.files.length)));

  const commits: CommitRow[] = [];
  const jobs: string[] = [];
  for (const i of order) {
    const c = contents[i]!;
    const b5 = Buffer.from(b5Bytes(digests[i]!));
    const inserted = await db.query<CommitRow>(
      `INSERT INTO commits (org_id, module_id, b5, created_by, source_control_url) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (module_id, b5) DO NOTHING RETURNING *`, [who.orgId, c.module.id, b5, who.userId, c.sourceControlUrl]);
    let commit = inserted.rows[0];
    if (commit) {
      await db.query(
        'INSERT INTO commit_files (commit_id, path, sha256, size) SELECT $1, unnest($2::text[]), unnest($3::bytea[]), unnest($4::int[])',
        [commit.id, c.files.map((f) => f.path), hashes[i], c.files.map((f) => f.content.length)]);
      const depCommitIds = [...allDeps[i]!].map((d) => (d.startsWith('c') ? commits[Number(d.slice(1))]!.id : d.slice(1)));
      if (depCommitIds.length) await db.query('INSERT INTO commit_deps (commit_id, dep_commit_id) SELECT $1, unnest($2::uuid[])', [commit.id, depCommitIds]);
      await db.query(`INSERT INTO audit_events (org_id, actor, token_id, action, target) VALUES ($1, $2, $3, 'commit.pushed', $4)`,
        [who.orgId, who.userId, who.tokenId, `${c.module.name}:${commit.id}`]);
      // Its SDK packages are built by the worker, saved with the commit or not at all.
      jobs.push((await db.query<{ id: string }>(`INSERT INTO jobs (kind, payload) VALUES ('sdk_build', $1) RETURNING id`, [{ commit_id: commit.id }])).rows[0]!.id);
    } else {
      commit = (await db.query<CommitRow>('SELECT * FROM commits WHERE module_id = $1 AND b5 = $2', [c.module.id, b5])).rows[0]!;
    }
    commits[i] = commit;
    for (const label of new Set([c.module.default_label, ...c.labels])) {
      await db.query(
        `INSERT INTO labels (org_id, module_id, name, commit_id, updated_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (module_id, name) DO UPDATE SET commit_id = EXCLUDED.commit_id, updated_by = EXCLUDED.updated_by, updated_at = now()
         WHERE labels.commit_id <> EXCLUDED.commit_id`, [who.orgId, c.module.id, label, commit.id, who.userId]);
    }
  }
  return { commits, jobs };
}

// Only after commit: start the builds now (JOB-5), with the worker as backstop, and log the pushes.
export function finishUpload(saved: Awaited<ReturnType<typeof upload>>) {
  for (const id of saved.jobs) setImmediate(() => void runNow(id));
  for (const c of saved.commits) event('commit.pushed', `commit:${c.id}`, { related: [`module:${c.module_id}`] });
}

export async function createModule(db: PoolClient, who: PushActor, name: string, description = '', defaultLabel = 'main'): Promise<ModuleRow> {
  if (!/^[a-z0-9][a-z0-9_-]{1,99}$/.test(name)) throw new ConnectError('invalid_argument', `invalid module name: ${name}`);
  const { rows } = await db.query<ModuleRow>(
    `INSERT INTO modules (org_id, name, description, default_label) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, name) DO NOTHING RETURNING *`, [who.orgId, name, description.slice(0, 350), defaultLabel || 'main']);
  if (!rows[0]) throw new ConnectError('already_exists', `module already exists: ${who.orgName}/${name}`);
  await db.query(`INSERT INTO audit_events (org_id, actor, token_id, action, target) VALUES ($1, $2, $3, 'module.created', $4)`, [who.orgId, who.userId, who.tokenId, name]);
  return rows[0];
}

export function registryApi(app: Hono<any>) { // eslint-disable-line @typescript-eslint/no-explicit-any
  serve(app, AuthnService, {
    getCurrentUser: async (_req, c) => {
      const who = await caller(c, 'read');
      return { user: create(AlphaUserSchema, { id: dashless(who.userId ?? who.tokenId), username: userName(who) }) };
    },
  });

  serve(app, UserService, {
    getCurrentUser: async (_req, c) => {
      const who = await caller(c, 'read');
      return { user: create(UserSchema, { id: dashless(who.userId ?? who.tokenId), name: userName(who), type: who.userId ? UserType.STANDARD : UserType.BOT, state: UserState.ACTIVE }) };
    },
  });

  serve(app, OwnerService, {
    getOwners: async (req, c) => {
      const who = await caller(c, 'read');
      return { owners: req.ownerRefs.map((ref) => {
        if (!ownerMatches(ref, who)) throw new ConnectError('not_found', 'owner not found');
        return { value: { case: 'organization' as const, value: orgMessage(who) } };
      }) };
    },
  });

  serve(app, OrganizationService, {
    getOrganizations: async (req, c) => {
      const who = await caller(c, 'read');
      return { organizations: req.organizationRefs.map((ref) => {
        const v = ref.value;
        if (!((v.case === 'name' && v.value === who.orgName) || (v.case === 'id' && v.value.toLowerCase() === dashless(who.orgId)))) throw new ConnectError('not_found', 'organization not found');
        return orgMessage(who);
      }) };
    },
  });

  serve(app, ModuleService, {
    getModules: async (req, c) => {
      const who = await caller(c, 'read');
      return { modules: await Promise.all(req.moduleRefs.map(async (ref) => moduleMessage(await findModule(pool, ref, who), who))) };
    },
    createModules: async (req, c) => {
      const who = await caller(c, 'admin');
      const created = await tx(async (db) => {
        // Before inserting the first manual module, compete for the same org row as the seed. A failed create rolls back both.
        if (req.values.length) await db.query(`UPDATE orgs SET hello_seed_state = 1 WHERE id = $1
          AND (hello_seed_state IS NULL OR hello_seed_state = 0)`, [who.orgId]);
        const out: ModuleRow[] = [];
        for (const v of req.values) {
          if (!ownerMatches(v.ownerRef, who)) throw new ConnectError('not_found', 'owner not found');
          out.push(await createModule(db, who, v.name, v.description, v.defaultLabelName));
        }
        return out;
      });
      return { modules: created.map((m) => moduleMessage(m, who)) };
    },
  });

  serve(app, CommitService, {
    getCommits: async (req, c) => {
      const who = await caller(c, 'read');
      return { commits: await Promise.all(req.resourceRefs.map(async (ref) => commitMessage(await findCommit(ref, who)))) };
    },
  });

  serve(app, GraphService, {
    getGraph: async (req, c) => {
      const who = await caller(c, 'read');
      const roots = await Promise.all(req.resourceRefs.map((ref) => findCommit(ref, who)));
      // commit_deps already contains the full transitive closure, on this registry only.
      const { rows: deps } = await pool.query<CommitRow & { parent: string }>(
        `WITH reachable AS (
           SELECT unnest($1::uuid[]) AS id
           UNION SELECT dep.id FROM commit_deps root JOIN commits dep ON dep.id = root.dep_commit_id
             WHERE root.commit_id = ANY($1) AND dep.org_id = $2
         )
         SELECT c.*, d.commit_id AS parent FROM reachable r JOIN commit_deps d ON d.commit_id = r.id
           JOIN commits c ON c.id = d.dep_commit_id WHERE c.org_id = $2`, [roots.map((r) => r.id), who.orgId]);
      const commits = [...new Map([...roots, ...deps].map((row) => [row.id, commitMessage(row)])).values()];
      const edges = deps.map((d) => ({ fromNode: { commitId: dashless(d.parent) }, toNode: { commitId: dashless(d.id) } }));
      return { graph: { commits, edges } };
    },
  });

  serve(app, DownloadService, {
    download: async (req, c) => {
      const who = await caller(c, 'read');
      return { contents: await Promise.all(req.values.map(async (v) => {
        const commit = await findCommit(v.resourceRef, who);
        for (const path of v.paths) checkPath(path);
        const paths = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
        const files = (await commitFiles(commit.id)).filter(({ path }) => !v.fileTypes.length || v.fileTypes.includes(
          path.endsWith('.proto') ? FileType.PROTO : path === 'LICENSE' ? FileType.LICENSE : FileType.DOC));
        if (!v.pathsAllowNotExist && v.paths.some((prefix) => !files.some((f) => paths(f.path, prefix)))) {
          throw new ConnectError('not_found', 'a requested path is not in the commit');
        }
        return { commit: commitMessage(commit), files: files.filter((f) => !v.paths.length || v.paths.some((prefix) => paths(f.path, prefix))) };
      })) };
    },
  });

  serve(app, UploadService, {
    upload: async (req, c) => {
      const who = await caller(c, 'write');
      const saved = await tx((db) => upload(db, req, who));
      finishUpload(saved);
      return { commits: saved.commits.map(commitMessage) };
    },
  });
}

// For the browse page: modules with their default label's latest commit.
export async function listModules(orgId: string) {
  const { rows } = await pool.query(
    `SELECT m.name, m.default_label, l.commit_id, c.created_at AS pushed_at, c.source_control_url,
            (SELECT count(*) FROM commits c2 WHERE c2.module_id = m.id)::int AS commits,
            (SELECT count(*) FROM commit_files f WHERE f.commit_id = l.commit_id AND f.path LIKE '%.proto')::int AS files
       FROM modules m
       LEFT JOIN labels l ON l.module_id = m.id AND l.name = m.default_label
       LEFT JOIN commits c ON c.id = l.commit_id
      WHERE m.org_id = $1 ORDER BY m.name`, [orgId]);
  return rows;
}
