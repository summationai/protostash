// Copies package versions consumers already pin from buf.build into this registry, byte for byte, so their lockfile
// checksums (uv.lock, yarn.lock) still match after they switch hosts.
//
//   BUF_BUILD_USER=… BUF_BUILD_TOKEN=… BSR_URL=https://<app>.ac0.app BSR_TOKEN=<admin token> \
//     node scripts/copy-from-bsr.ts <pin file> [<pin file> …]
//
// A pin file holds one pinned version per line, read from your consumers' lockfiles: `name==version` for a Python
// package (`acme-common-grpc-python==1.85.2.1.20261102101530+0b5e2a1c9d4f`) and `@buf/name@version` for an npm one
// (`@buf/acme_common.bufbuild_es@2.17.0-20261102101530-0b5e2a1c9d4f.1`); `#` starts a comment. A version already here
// is left alone. Tokens come from the environment and are never printed.
import { readFileSync } from 'node:fs';

if (!process.argv[2]) throw new Error('usage: node scripts/copy-from-bsr.ts <pin file> [<pin file> …]');

const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`set ${k}`); return v; };
const BUF = 'https://buf.build';
const bufAuth = { authorization: `Basic ${Buffer.from(`${env('BUF_BUILD_USER')}:${env('BUF_BUILD_TOKEN')}`).toString('base64')}` };
const bufBearer = { authorization: `Bearer ${env('BUF_BUILD_TOKEN')}` };
const BSR = env('BSR_URL').replace(/\/+$/, '');
const bsrAuth = { authorization: `Bearer ${env('BSR_TOKEN')}` };

async function get(url: string, headers: Record<string, string>): Promise<Buffer> {
  const r = await fetch(url, { headers });
  if (!r.ok) throw new Error(`${r.status} from ${url.split('?')[0]}`);
  return Buffer.from(await r.arrayBuffer());
}

async function put(registry: 'python' | 'npm', filename: string, body: Buffer) {
  const r = await fetch(`${BSR}/gen/copy/${registry}/${encodeURIComponent(filename)}`, { method: 'PUT', headers: { ...bsrAuth, 'content-type': 'application/octet-stream' }, body });
  if (r.status !== 201) throw new Error(`${r.status} copying ${filename}: ${await r.text()}`);
}

async function exists(url: string, headers: Record<string, string>) {
  return (await fetch(url, { headers })).ok;
}

async function python(pin: string) {
  const [name, version] = pin.split('==') as [string, string];
  const filename = `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`;
  const index = (await get(`${BSR}/gen/python/${name}/`, bsrAuth).catch(() => Buffer.from(''))).toString();
  if (index.includes(`>${filename}<`)) return 'kept';
  const page = (await get(`${BUF}/gen/python/${name}/`, bufAuth)).toString();
  const href = [...page.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replace(/#.*$/, '')).find((h) => decodeURIComponent(h).endsWith(`/${filename}`));
  if (!href) throw new Error(`buf.build has no ${filename}`);
  await put('python', filename, await get(new URL(href, `${BUF}/gen/python/${name}/`).toString(), bufAuth));
  return 'copied';
}

async function npm(pin: string) {
  const at = pin.lastIndexOf('@');
  const name = pin.slice(0, at), version = pin.slice(at + 1);
  const filename = `${name.split('/')[1]}-${version}.tgz`;
  if (await exists(`${BSR}/gen/npm/v1/${name}/-/${filename}`, bsrAuth)) return 'kept';
  const doc = JSON.parse((await get(`${BUF}/gen/npm/v1/${name.replace('/', '%2f')}`, bufBearer)).toString()) as { versions: Record<string, { dist: { tarball: string } }> };
  const tarball = doc.versions[version]?.dist.tarball;
  if (!tarball) throw new Error(`buf.build has no ${name}@${version}`);
  await put('npm', filename, await get(tarball, bufBearer));
  return 'copied';
}

const lines = (f: string) => readFileSync(f, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
const work: (() => Promise<[string, string]>)[] = [];
for (const file of process.argv.slice(2)) {
  for (const pin of lines(file)) work.push(async () => [pin, pin.startsWith('@buf/') ? await npm(pin) : await python(pin)]);
}
const counts: Record<string, number> = {};
const failures: string[] = [];
await Promise.all(Array.from({ length: 4 }, async () => {
  for (let job = work.shift(); job; job = work.shift()) {
    try { const [, outcome] = await job(); counts[outcome] = (counts[outcome] ?? 0) + 1; } catch (e) { failures.push((e as Error).message); }
  }
}));
console.log(JSON.stringify({ ...counts, failed: failures.length }));
for (const f of failures) console.log('  ', f);
process.exit(failures.length ? 1 : 0);
