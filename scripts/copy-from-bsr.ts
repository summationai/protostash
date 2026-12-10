// Copies package versions consumers already pin from buf.build into this registry, byte for byte, so their lockfiles keep
// the same versions (and checksums, where they record them) after they switch hosts. Then checks every pin: the file this
// registry serves, and the hash its index or packument states, must match buf.build's file exactly.
//
//   BUF_BUILD_USER=… BUF_BUILD_TOKEN=… BSR_URL=https://<registry> BSR_TOKEN=<admin token> \
//     node scripts/copy-from-bsr.ts [--check] <uv.lock | yarn.lock | package-lock.json | pin file> …
//
// --check copies nothing: it only compares, so BSR_TOKEN can be any token that reads this registry.
//
// A lockfile contributes the packages it resolves from buf.build: in uv.lock, a package whose source is buf.build's
// Python registry; in yarn.lock or package-lock.json, every @buf/ package (the @buf scope's registry isn't recorded in
// yarn.lock, so run this on lockfiles made while the scope still pointed at buf.build). A pin file holds one version per
// line: `name==version` for a Python package (`acme-common-grpc-python==1.85.2.1.20261102101530+0b5e2a1c9d4f`) and
// `@buf/name@version` for an npm one (`@buf/acme_common.bufbuild_es@2.17.0-20261102101530-0b5e2a1c9d4f.1`); `#` starts
// a comment, at the start of a line or after a pin. A version already here is left alone, then checked like the rest.
// Tokens come from the environment and are never printed.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUF = 'https://buf.build';

// The pins a file names: a uv.lock, a yarn.lock, a package-lock.json, or a pin file.
export function pinsIn(file: string, raw: string): string[] {
  const name = basename(file);
  const text = raw.replaceAll('\r\n', '\n');
  if (name === 'uv.lock') {
    return text.split(/^\[\[package\]\]$/m).flatMap((block) => {
      const field = (k: string) => block.match(new RegExp(`^${k} = "([^"]+)"$`, 'm'))?.[1];
      const registry = block.match(/^source = \{ registry = "([^"]+)" \}$/m)?.[1]?.replace(/\/+$/, '');
      const n = field('name'), v = field('version');
      return n && v && registry === `${BUF}/gen/python` ? [`${n}==${v}`] : [];
    });
  }
  if (name === 'yarn.lock') {
    // Yarn 2+: `resolution: "@buf/x@npm:1.2.3"`. Yarn 1: `resolved "https://…/@buf/x/-/x-1.2.3.tgz…"`.
    const berry = [...text.matchAll(/^\s+resolution: "(@buf\/[^@"]+)@npm:([^"]+)"$/gm)].map((m) => `${m[1]}@${m[2]}`);
    const classic = [...text.matchAll(/^\s+resolved "[^"]*\/(@buf\/([^/"]+))\/-\/\2-([^/"]+?)\.tgz[^"]*"$/gm)].map((m) => `${m[1]}@${m[3]}`);
    return [...berry, ...classic];
  }
  if (name === 'package-lock.json') {
    const lock = JSON.parse(text) as { packages?: Record<string, { version?: string }> };
    return Object.entries(lock.packages ?? {}).flatMap(([path, p]) => {
      const n = path.match(/(?:^|\/)node_modules\/(@buf\/[^/]+)$/)?.[1];
      return n && p.version ? [`${n}@${p.version}`] : [];
    });
  }
  return text.split('\n').map((l) => l.replace(/#.*$/, '').trim()).filter(Boolean);
}

const sha = (alg: 'sha256' | 'sha512', b: Buffer) => createHash(alg).update(b);

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const files = args.filter((a) => a !== '--check');
  if (!files.length) throw new Error('usage: node scripts/copy-from-bsr.ts [--check] <lockfile or pin file> …');

  const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`set ${k}`); return v; };
  const bufAuth = { authorization: `Basic ${Buffer.from(`${env('BUF_BUILD_USER')}:${env('BUF_BUILD_TOKEN')}`).toString('base64')}` };
  const bufBearer = { authorization: `Bearer ${env('BUF_BUILD_TOKEN')}` };
  const BSR = env('BSR_URL').replace(/\/+$/, '');
  const bsrAuth = { authorization: `Bearer ${env('BSR_TOKEN')}` };

  // Errors name the path only: never a query string or a header.
  async function get(url: string, headers: Record<string, string>): Promise<Buffer> {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(120_000) });
    if (!r.ok) throw Object.assign(new Error(`${r.status} from ${url.split('?')[0]}`), { status: r.status });
    return Buffer.from(await r.arrayBuffer());
  }
  // An index or packument that isn't there is empty; any other failure (a refused token, a 5xx) stops that pin.
  const absent = <T>(empty: T) => (e: Error & { status?: number }): T => { if (e.status === 404) return empty; throw e; };
  const withoutHash = (u: URL) => { const c = new URL(u); c.hash = ''; return c.toString(); };
  // This registry's file, fetched by its path at BSR_URL whatever host its links name.
  const here = (u: URL) => new URL(u.pathname, BSR).toString();
  const hrefs = (page: string, base: string) => [...page.matchAll(/href="([^"]+)"/g)].map((m) => new URL(m[1]!.replaceAll('&amp;', '&'), base));

  async function put(registry: 'python' | 'npm', filename: string, body: Buffer) {
    const r = await fetch(`${BSR}/gen/copy/${registry}/${encodeURIComponent(filename)}`, { method: 'PUT', headers: { ...bsrAuth, 'content-type': 'application/octet-stream' }, body: new Uint8Array(body), signal: AbortSignal.timeout(120_000) });
    if (r.status !== 201) throw new Error(`${r.status} copying ${filename}: ${(await r.text()).slice(0, 300)}`);
  }

  // Each pin: copy it unless it's here (or --check), then compare what this registry serves with buf.build's file.
  async function python(pin: string): Promise<string> {
    const [name, version] = pin.split('==') as [string, string];
    const filename = `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`;
    const find = async (base: string, headers: Record<string, string>) => {
      const page = await get(base, headers).then((b) => b.toString()).catch(absent(''));
      return hrefs(page, base).find((u) => decodeURIComponent(u.pathname).endsWith(`/${filename}`));
    };
    const theirUrl = await find(`${BUF}/gen/python/${name}/`, bufAuth);
    if (!theirUrl) throw new Error(`buf.build has no ${filename}`);
    const theirs = await get(withoutHash(theirUrl), bufAuth);
    let outcome = 'kept';
    let ours = await find(`${BSR}/gen/python/${name}/`, bsrAuth);
    if (!ours) {
      if (check) throw new Error(`missing here: ${filename}`);
      await put('python', filename, theirs);
      outcome = 'copied';
      ours = await find(`${BSR}/gen/python/${name}/`, bsrAuth);
      if (!ours) throw new Error(`copied but not listed: ${filename}`);
    }
    const stated = ours.hash.match(/^#sha256=([0-9a-f]{64})$/)?.[1];
    const want = sha('sha256', theirs).digest('hex');
    if (stated !== want) throw new Error(`differs: ${filename} (this registry's index states another sha256)`);
    if (sha('sha256', await get(here(ours), bsrAuth)).digest('hex') !== want) throw new Error(`differs: ${filename} (the file this registry serves)`);
    return outcome;
  }

  async function npm(pin: string): Promise<string> {
    const at = pin.lastIndexOf('@');
    const name = pin.slice(0, at), version = pin.slice(at + 1);
    const filename = `${name.split('/')[1]}-${version}.tgz`;
    type Doc = { versions?: Record<string, { dist: { tarball: string; integrity?: string } }> };
    const doc = async (base: string, headers: Record<string, string>) =>
      JSON.parse((await get(`${base}/gen/npm/v1/${name.replace('/', '%2f')}`, headers).catch(absent(Buffer.from('{}')))).toString()) as Doc;
    const tarball = (await doc(BUF, bufBearer)).versions?.[version]?.dist.tarball;
    if (!tarball) throw new Error(`buf.build has no ${name}@${version}`);
    const theirs = await get(tarball, bufBearer);
    let outcome = 'kept';
    let ours = (await doc(BSR, bsrAuth)).versions?.[version]?.dist;
    if (!ours) {
      if (check) throw new Error(`missing here: ${name}@${version}`);
      await put('npm', filename, theirs);
      outcome = 'copied';
      ours = (await doc(BSR, bsrAuth)).versions?.[version]?.dist;
      if (!ours) throw new Error(`copied but not listed: ${name}@${version}`);
    }
    if (ours.integrity !== `sha512-${sha('sha512', theirs).digest('base64')}`) throw new Error(`differs: ${name}@${version} (this registry's packument states another integrity)`);
    if (!(await get(here(new URL(ours.tarball)), bsrAuth)).equals(theirs)) throw new Error(`differs: ${name}@${version} (the file this registry serves)`);
    return outcome;
  }

  const pins = [...new Set(files.flatMap((f) => pinsIn(f, readFileSync(f, 'utf8'))))];
  const work = pins.map((pin) => async () => (pin.startsWith('@buf/') ? npm(pin) : python(pin)));
  const counts: Record<string, number> = {};
  const failures: string[] = [];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let job = work.shift(); job; job = work.shift()) {
      try { const outcome = await job(); counts[outcome] = (counts[outcome] ?? 0) + 1; } catch (e) { failures.push((e as Error).message); }
    }
  }));
  console.log(JSON.stringify({ pins: pins.length, ...counts, identical: pins.length - failures.length, failed: failures.length }));
  for (const f of failures) console.log('  ', f);
  process.exit(failures.length ? 1 : 0);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
