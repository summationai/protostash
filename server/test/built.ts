// For tests that build or start the app (readable.test.ts, dev-mirror.test.ts, smoke-modes.test.ts; never imported by the
// app): a copy of the app's source in a temp folder, with node_modules linked, so a test can place fixture files, change a
// file or build without touching the working tree, and tests running at once don't collide. Plus a throwaway Postgres
// and a way to start the copy's server for real.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { createServer as http } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const PARTS = ['server', 'web', 'migrations', 'examples/hello-world', 'agentcloud.toml', 'features.toml', 'package.json', 'tsconfig.json', 'vite.config.ts', 'icon.svg'];

// under: a path of folders to put the copy in, inside the temp folder (a checkout under a folder named build, say).
export function appCopy(prefix: string, under = ''): { dir: string; remove: () => void } {
  // The real path (macOS's tmpdir is a symlink): Vite compares /@fs/ paths with real ones.
  const top = realpathSync(mkdtempSync(join(tmpdir(), `${prefix}-`)));
  const dir = join(top, under);
  mkdirSync(dir, { recursive: true });
  for (const part of PARTS) {
    cpSync(join(REPO, part), join(dir, part), {
      recursive: true,
      // Never a build's output: each copy builds its own.
      filter: (src) => !/^web\/dist(\/|$)/.test(relative(REPO, src)),
    });
  }
  symlinkSync(join(REPO, 'node_modules'), join(dir, 'node_modules'), 'dir');
  return { dir, remove: () => rmSync(top, { recursive: true, force: true }) };
}

export const run = (dir: string, cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
const vite = (dir: string) => join(dir, 'node_modules', '.bin', 'vite');
// npm run build's steps, separately, so a test can place fixture files in web/dist between the UI build and the
// prerender.
export const buildUi = (dir: string, env: NodeJS.ProcessEnv = {}) => run(dir, vite(dir), ['build', '--logLevel', 'error'], env);
export const prerender = (dir: string) => {
  const ssr = run(dir, vite(dir), ['build', '--ssr', 'src/prerender.tsx', '--outDir', '../build/.prerender', '--logLevel', 'error']);
  return ssr.status === 0 ? run(dir, process.execPath, ['build/.prerender/prerender.js']) : ssr;
};
// npm run build itself, as agent.cloud's image build runs it (the Dockerfile): the release's own command, so a test on its
// output fails if the script stops writing build/pages.json.
export const npmBuild = (dir: string) => run(dir, 'npm', ['run', 'build', '--silent']);
// Files under dir that hold the prerendered bundle, by content, whatever they're named: its name slot
// (readable.ts NAME_SLOT) appears in nothing a build serves, and its keys in no Vite output.
export function bundleCopies(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((file) => { const text = readFileSync(file, 'latin1'); return text.includes('PROTOSTASHREGISTRYNAMESLOT') || text.includes('"signedOut":'); });
}
export function ok(r: ReturnType<typeof run>, what: string) { assert.equal(r.status, 0, `${what} failed:\n${r.stdout}\n${r.stderr}`); }

// A throwaway database with the app's migrations, or null without a local Postgres.
export function database(name: string): { url: string; psql: (sql: string) => void } | null {
  const db = `${name}_${process.pid}_${randomBytes(3).toString('hex')}`;
  if (spawnSync('createdb', [db], { encoding: 'utf8' }).status !== 0) return null;
  for (const file of readdirSync(join(REPO, 'migrations')).sort()) {
    const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', join(REPO, 'migrations', file)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  process.on('exit', () => spawnSync('dropdb', ['--if-exists', '--force', db]));
  return {
    url: `postgres://localhost/${db}`,
    psql: (sql) => { const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-c', sql], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); },
  };
}

// A signed-in person with this role (null: in no organization), as a session cookie (the mirror's name, AGENTCLOUD_MIRROR).
export function session(db: NonNullable<ReturnType<typeof database>>, role: 'owner' | 'member' | null): string {
  const id = randomUUID(), raw = randomBytes(32).toString('base64url');
  db.psql(`INSERT INTO users (id, email, role) VALUES ('${id}', '${id.slice(0, 8)}@example.test', ${role ? `'${role}'` : 'NULL'});
    INSERT INTO sessions (token_hash, user_id, expires_at, checked_at) VALUES ('${createHash('sha256').update(raw).digest('hex')}', '${id}', now() + interval '1 hour', now());`);
  return `session=${raw}`;
}

export const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, () => { const { port } = s.address() as { port: number }; s.close(() => resolve(port)); }); });

// A tiny local bucket for built-server tests: startup stores bytes via the same S3 client as a Buf push.
let bucket: Promise<string> | undefined;
function storageEndpoint() {
  return bucket ??= new Promise<string>((resolve) => {
    const objects = new Map<string, Buffer>();
    const server = http(async (req, res) => {
      const key = req.url!.split('?')[0]!;
      if (req.method === 'PUT') {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        objects.set(key, Buffer.concat(chunks));
        res.end();
      } else if (req.method === 'GET' && objects.has(key)) {
        res.end(objects.get(key));
      } else {
        res.writeHead(404).end();
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)).unref();
  });
}

// The copy's web or worker entrypoint, started for real, with the given environment.
export async function start(dir: string, script: 'server/main.ts' | 'server/dev.ts' | 'server/worker.ts', dbUrl: string, env: NodeJS.ProcessEnv = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [script], {
    cwd: dir,
    env: { ...process.env, REGISTRY_ADMINS: '', PARITY_REPORT_TO: '', REGISTRY_OWNER: '', REGISTRY_SUSPENDED: '', AGC_AUTH_PROVIDER: '', AGC_PREVIEW_EXPIRES_AT: '', AGENTCLOUD_APP_URL: '',
      PORT: String(port), DATABASE_URL: dbUrl, AGENTCLOUD_MIRROR: '1', AGC_AUTH_URL: 'http://127.0.0.1:9', AGC_AUTH_TOKEN: 'test-token-not-a-secret',
      AGC_STORAGE_ENDPOINT: await storageEndpoint(), AGC_STORAGE_BUCKET: 'registry-test', AGC_STORAGE_PREFIX: `${new URL(dbUrl).pathname.slice(1)}/`,
      AGC_STORAGE_ACCESS_KEY_ID: 'test-storage-key', AGC_STORAGE_SECRET_ACCESS_KEY: 'test-storage-secret',
      AGC_EMAIL_URL: '', AGC_EMAIL_TOKEN: '', ...env },
    stdio: ['ignore', script === 'server/worker.ts' ? 'pipe' : 'ignore', 'pipe'],
  });
  let stderr = '', stdout = '';
  child.stderr?.on('data', (d) => { stderr += d; });
  child.stdout?.on('data', (d) => { stdout += d; });
  const base = `http://127.0.0.1:${port}`;
  for (const until = Date.now() + 20_000; ;) {
    if (script === 'server/worker.ts' ? stdout.includes('"msg":"worker ready"')
      : await fetch(`${base}/api/health`).then((r) => r.ok, () => false)) break;
    if (child.exitCode !== null || Date.now() > until) { child.kill(); throw new Error(`${script} didn't start: ${stderr.slice(-800)}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { base, stderr: () => stderr, stop: () => new Promise<void>((r) => { if (child.exitCode !== null || child.signalCode !== null) return r(); child.once('exit', () => r()); child.kill('SIGTERM'); }) };
}
