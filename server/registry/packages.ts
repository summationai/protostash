// SDK packages, named, versioned and laid out as buf.build's generated SDKs are, so consumers change only the index URL.
//   Python  <owner>-<module>-<plugin owner>-<plugin name>   e.g. acme-common-grpc-python
//           <plugin version>.<revision>.<commit time>+<commit id[:12]>   e.g. 1.85.2.1.20261102101530+0b5e2a1c9d4f
//   npm     @buf/<owner>_<module>.<plugin owner>_<plugin name>   e.g. @buf/acme_common.bufbuild_es
//           <plugin version>-<commit time>-<commit id[:12]>.<revision>   e.g. 2.17.0-20261102101530-0b5e2a1c9d4f.1
// A wheel is a zip whose entries, METADATA, WHEEL and RECORD are laid out as buf.build's (server/packages.test.ts says
// what is checked, and how).
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib';
import type { Generated, Plugin } from './toolchain.ts';
import { CURRENT, type PluginVersion, type SdkSet } from './toolchain.ts';

export type Dep = { module: string; commitId: string; createdAt: Date };
export type Target = { owner: string; module: string; commitId: string; createdAt: Date; deps: Dep[]; host: string };
export type Built = { registry: 'python' | 'npm'; name: string; version: string; filename: string; body: Buffer; requiresPython?: string; manifest?: NpmManifest };
export type NpmManifest = { name: string; version: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> };

// What each plugin's package needs at runtime, and which sibling plugin's package it builds on (bufbuild/plugins'
// buf.plugin.yaml, registry.python.deps and deps), with the minimum versions of the package's own set.
const PYTHON: Partial<Record<Plugin, { runtime: (set: SdkSet) => string[]; sibling?: Plugin }>> = {
  'protocolbuffers/pyi': { runtime: (set) => [`protobuf>=${set.runtime.protobuf}`, 'types-protobuf'] },
  'protocolbuffers/python': { runtime: (set) => [`protobuf>=${set.runtime.protobuf}`], sibling: 'protocolbuffers/pyi' },
  'grpc/python': { runtime: (set) => [`grpcio>=${set.runtime.grpcio}`], sibling: 'protocolbuffers/python' },
};
const NPM_PEERS: Partial<Record<Plugin, Record<string, string>>> = { 'bufbuild/es': { '@bufbuild/protobuf': '^2.17.0' } };
const REQUIRES_PYTHON = '>=3.10';

const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);
const short = (commitId: string) => commitId.replaceAll('-', '').slice(0, 12);
const pluginOwner = (p: Plugin) => p.split('/') as [string, string];

export const pythonName = (owner: string, module: string, plugin: Plugin) => { const [o, n] = pluginOwner(plugin); return `${owner}-${module}-${o}-${n}`; };
export const npmName = (owner: string, module: string, plugin: Plugin) => { const [o, n] = pluginOwner(plugin); return `@buf/${owner}_${module}.${o}_${n}`; };
// A set's version of one of its plugins (a set builds only the plugins it lists).
export const pluginVersion = (set: SdkSet, plugin: Plugin): PluginVersion => {
  const v = set.plugins[plugin];
  if (!v) throw new Error(`plugin set ${set.id} has no ${plugin}`);
  return v;
};
const pyBase = (v: PluginVersion) => `${v.version}.${v.revision}`;
const nextMajor = (v: PluginVersion) => `${Number(v.version.split('.')[0]) + 1}`;
export const pythonVersion = (plugin: Plugin, createdAt: Date, commitId: string, set: SdkSet = CURRENT) => `${pyBase(pluginVersion(set, plugin))}.${stamp(createdAt)}+${short(commitId)}`;
export const npmVersion = (plugin: Plugin, createdAt: Date, commitId: string, set: SdkSet = CURRENT) => {
  const v = pluginVersion(set, plugin);
  return `${v.version}-${stamp(createdAt)}-${short(commitId)}.${v.revision}`;
};
// The version prefix every package of a set's plugin starts with, e.g. "33.5.0.1." (Python) or "2.17.0-" (npm).
export const versionPrefix = (set: SdkSet, plugin: Plugin) => {
  const v = pluginVersion(set, plugin);
  return plugin === 'bufbuild/es' ? `${v.version}-` : `${pyBase(v)}.`;
};

// --- wheels -----------------------------------------------------------------------------------------------------------

// A zip of stored-then-deflated entries with zeroed timestamps (DOS 1980-00-00 00:00, as buf.build's wheels have).
export function zip(entries: { path: string; data: Buffer }[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.path, 'utf8');
    const packed = deflateRawSync(e.data);
    const crc = crc32(e.data);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x0800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0, 10); head.writeUInt16LE(0, 12); head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18); head.writeUInt32LE(e.data.length, 22); head.writeUInt16LE(name.length, 26); head.writeUInt16LE(0, 28);
    local.push(head, name, packed);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(packed.length, 20);
    cd.writeUInt32LE(e.data.length, 24); cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0o100600 << 16 >>> 0, 38); cd.writeUInt32LE(offset, 42);
    central.push(cd, name);
    offset += head.length + name.length + packed.length;
  }
  const cdBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cdBuf.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cdBuf, end]);
}

// URL-safe base64 that keeps its '=' padding, as buf.build's RECORD files have it.
const recordHash = (b: Buffer) => createHash('sha256').update(b).digest('base64').replaceAll('+', '-').replaceAll('/', '_');

// Every requirement stays inside the wheel's own set: its runtime minimum, each dependency module's package from the same
// plugin version (~=), and the sibling package from the same set (>= its own commit's time, < the sibling plugin's next
// major), so pinning one set's package can never pull in another set's.
export function wheel(t: Target, plugin: Plugin, files: Generated[], set: SdkSet = CURRENT): Built {
  const spec = PYTHON[plugin]!;
  const name = pythonName(t.owner, t.module, plugin);
  const version = pythonVersion(plugin, t.createdAt, t.commitId, set);
  const own = pluginVersion(set, plugin);
  const sibling = spec.sibling ? pluginVersion(set, spec.sibling) : null;
  const requires = [
    ...spec.runtime(set),
    ...t.deps.map((d) => `${pythonName(t.owner, d.module, plugin)}~=${pyBase(own)}.${stamp(d.createdAt)}`),
    ...(spec.sibling && sibling ? [`${pythonName(t.owner, t.module, spec.sibling)}<${nextMajor(sibling)},>=${pyBase(sibling)}.${stamp(t.createdAt)}`] : []),
  ].sort();
  const metadata = Buffer.from([
    'Metadata-Version: 2.4', `Name: ${name}`, `Version: ${version}`,
    `Summary: This package contains generated code for the protobuf module ${t.owner}/${t.module} when generated with the plugin ${plugin}.`,
    `Requires-Python: ${REQUIRES_PYTHON}`, ...requires.map((r) => `Requires-Dist: ${r}`), '',
  ].join('\n'));
  const wheelFile = Buffer.from('Wheel-Version: 1.0\nGenerator: Buf Python Repository\nRoot-Is-Purelib: true\nTag: py3-none-any\n');
  const code = files.map((f) => ({ path: f.path, data: f.content }));
  if (plugin === 'protocolbuffers/pyi') {
    for (const top of new Set(files.map((f) => f.path.split('/')[0]!))) code.push({ path: `${top}/py.typed`, data: Buffer.alloc(0) });
  }
  code.sort((a, b) => (a.path < b.path ? -1 : 1));
  const info = `${name.replaceAll('-', '_')}-${version}.dist-info`;
  const record = Buffer.from([
    ...[...code, { path: `${info}/METADATA`, data: metadata }, { path: `${info}/WHEEL`, data: wheelFile }].map((e) => `${e.path},sha256=${recordHash(e.data)},${e.data.length}`),
    `${info}/RECORD,,`, '',
  ].join('\n'));
  const body = zip([...code, { path: `${info}/METADATA`, data: metadata }, { path: `${info}/RECORD`, data: record }, { path: `${info}/WHEEL`, data: wheelFile }]);
  return { registry: 'python', name, version, filename: `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`, body, requiresPython: REQUIRES_PYTHON };
}

// --- npm tarballs ------------------------------------------------------------------------------------------------------

function tarHeader(path: string, size: number): Buffer {
  const h = Buffer.alloc(512);
  h.write(path, 0, 100, 'utf8');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136);
  // devmajor and devminor written as octal zeros, as buf.build's tarballs have them: yarn's extractor stops reading a
  // tarball at the first header that leaves them empty.
  h.write('        ', 148); h.write('0', 156); h.write('ustar\0', 257); h.write('00', 263); h.write('0000000\0', 329); h.write('0000000\0', 337);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

export function tarball(t: Target, plugin: Plugin, files: Generated[], set: SdkSet = CURRENT): Built {
  const name = npmName(t.owner, t.module, plugin);
  const version = npmVersion(plugin, t.createdAt, t.commitId, set);
  const own = pluginVersion(set, plugin);
  const dependencies = Object.fromEntries(t.deps.map((d) => [npmName(t.owner, d.module, plugin), npmVersion(plugin, d.createdAt, d.commitId, set)]));
  const manifest: NpmManifest = { name, version, ...(t.deps.length ? { dependencies } : {}), peerDependencies: NPM_PEERS[plugin] };
  const pkg = {
    type: 'module', name, version,
    description: `This package contains generated code for the protobuf module ${t.host}/${t.owner}/${t.module}:${t.commitId.replaceAll('-', '')} when generated with the plugin buf.build/${plugin}:v${own.version} revision:${own.revision}`,
    ...(manifest.dependencies ? { dependencies: manifest.dependencies } : {}),
    peerDependencies: manifest.peerDependencies,
  };
  const entries = [{ path: 'package/package.json', data: Buffer.from(JSON.stringify(pkg, null, 2)) },
    ...files.map((f) => ({ path: `package/${f.path}`, data: f.content }))];
  const parts: Buffer[] = [];
  for (const e of entries) {
    if (Buffer.byteLength(e.path) > 100) throw new Error(`path too long for a tarball: ${e.path}`);
    parts.push(tarHeader(e.path, e.data.length), e.data, Buffer.alloc((512 - (e.data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  const body = gzipSync(Buffer.concat(parts));
  return { registry: 'npm', name, version, filename: `${name.split('/')[1]}-${version}.tgz`, body, manifest };
}

export function build(t: Target, generated: Partial<Record<Plugin, Generated[]>>, set: SdkSet = CURRENT): (Built & { plugin: Plugin })[] {
  return (Object.entries(generated) as [Plugin, Generated[]][]).filter(([, files]) => files.length)
    .map(([plugin, files]) => ({ plugin, ...(plugin === 'bufbuild/es' ? tarball(t, plugin, files, set) : wheel(t, plugin, files, set)) }));
}

// --- reading packages (copies from buf.build, tests) -----------------------------------------------------------------

export function unzip(body: Buffer): { path: string; data: Buffer }[] {
  const end = body.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error('not a zip');
  const count = body.readUInt16LE(end + 10);
  let p = body.readUInt32LE(end + 16);
  const out: { path: string; data: Buffer }[] = [];
  for (let i = 0; i < count; i++) {
    if (body.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = body.readUInt16LE(p + 10), size = body.readUInt32LE(p + 20), nameLen = body.readUInt16LE(p + 28);
    const extraLen = body.readUInt16LE(p + 30), commentLen = body.readUInt16LE(p + 32), at = body.readUInt32LE(p + 42);
    const path = body.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = at + 30 + body.readUInt16LE(at + 26) + body.readUInt16LE(at + 28);
    const raw = body.subarray(start, start + size);
    out.push({ path, data: method === 0 ? Buffer.from(raw) : inflateRawSync(raw) });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export function untar(tgz: Buffer): { path: string; data: Buffer }[] {
  const tar = gunzipSync(tgz, { maxOutputLength: 256 * 1024 * 1024 });
  const out: { path: string; data: Buffer }[] = [];
  for (let p = 0; p + 512 <= tar.length;) {
    const h = tar.subarray(p, p + 512);
    if (h.every((b) => b === 0)) break;
    const field = (o: number, n: number) => h.subarray(o, o + n).toString('utf8').replace(/\0.*$/s, '');
    const prefix = field(345, 155);
    const path = (prefix ? `${prefix}/` : '') + field(0, 100);
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1);
    if (type === '0' || type === '') out.push({ path, data: Buffer.from(tar.subarray(p + 512, p + 512 + size)) });
    p += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}
