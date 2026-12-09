// SDK packages: wheels and npm tarballs named and laid out as buf.build's (registry/packages.ts). Two kinds of check.
//
// 1. The layout, written out here: each wheel's METADATA and WHEEL text, the order of its entries, RECORD's hash and size
//    for every entry, py.typed in .pyi wheels; each tarball's package.json and every tar header's fields. These are the
//    properties packages.ts matched buf.build's own packages on, byte for byte, when it was written (on earlier
//    fixtures that can't be published).
// 2. A regression snapshot. test/fixtures/sdk holds every package for two invented modules, test/fixtures/b5/common and
//    orders (which depends on common), built by scripts/sdk-fixtures.ts: code from the pinned toolchain in the app's
//    image, packaged by packages.ts. That toolchain, run the same way, reproduced the code inside buf.build's packages
//    byte for byte on the earlier fixtures. Rebuilding each package from its own code must give the same bytes.
//
// Neither compares with buf.build itself: these modules were never pushed there. Rebuild the fixtures with
// scripts/sdk-fixtures.ts when the toolchain or SETS changes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test } from 'node:test';
import { tarball, unzip, untar, wheel, type Target } from './registry/packages.ts';
import { SETS, type Plugin, type SdkSet } from './registry/toolchain.ts';

const fixture = (name: string) => readFileSync(new URL(`../test/fixtures/sdk/${name}`, import.meta.url));
const host = 'registry.example.test';
const common: Target = { owner: 'acme', module: 'common', commitId: '0b5e2a1c9d4f4e7a8c3b6d2e1f0a9b8c', createdAt: new Date('2026-11-02T10:15:30Z'), deps: [], host };
const orders: Target = { owner: 'acme', module: 'orders', commitId: '7c1d3e5f2a4b4c6d8e0f1a2b3c4d5e6f', createdAt: new Date('2026-11-03T14:20:45Z'),
  deps: [{ module: 'common', commitId: common.commitId, createdAt: common.createdAt }], host };

const C = '20261102101530', O = '20261103142045';
const [CURRENT, PROTOBUF6] = SETS as [SdkSet, SdkSet];
// What each wheel requires, all from its own plugin set: its runtime minimum (what the set's generated code checks at
// import), the same plugin's package for each dependency (~= that commit's time), and the sibling plugin's package it
// builds on (>= its own commit's time, < that plugin's next major). Sorted, as buf.build lists them.
const wheels = (set: SdkSet, PY: string, GRPC: string, next: string, protobuf: string, grpcio: string) => [
  { set, t: common, plugin: 'protocolbuffers/python' as Plugin, version: `${PY}.${C}+0b5e2a1c9d4f`, requires: [`acme-common-protocolbuffers-pyi<${next},>=${PY}.${C}`, `protobuf>=${protobuf}`] },
  { set, t: common, plugin: 'protocolbuffers/pyi' as Plugin, version: `${PY}.${C}+0b5e2a1c9d4f`, requires: [`protobuf>=${protobuf}`, 'types-protobuf'] },
  { set, t: common, plugin: 'grpc/python' as Plugin, version: `${GRPC}.${C}+0b5e2a1c9d4f`, requires: [`acme-common-protocolbuffers-python<${next},>=${PY}.${C}`, `grpcio>=${grpcio}`] },
  { set, t: orders, plugin: 'protocolbuffers/python' as Plugin, version: `${PY}.${O}+7c1d3e5f2a4b`,
    requires: [`acme-common-protocolbuffers-python~=${PY}.${C}`, `acme-orders-protocolbuffers-pyi<${next},>=${PY}.${O}`, `protobuf>=${protobuf}`] },
  { set, t: orders, plugin: 'protocolbuffers/pyi' as Plugin, version: `${PY}.${O}+7c1d3e5f2a4b`, requires: [`acme-common-protocolbuffers-pyi~=${PY}.${C}`, `protobuf>=${protobuf}`, 'types-protobuf'] },
  { set, t: orders, plugin: 'grpc/python' as Plugin, version: `${GRPC}.${O}+7c1d3e5f2a4b`,
    requires: [`acme-common-grpc-python~=${GRPC}.${C}`, `acme-orders-protocolbuffers-python<${next},>=${PY}.${O}`, `grpcio>=${grpcio}`] },
];
const WHEELS = [
  ...wheels(CURRENT, '36.2.0.1', '1.85.2.1', '37', '7.36.2', '1.85.1'),
  ...wheels(PROTOBUF6, '33.5.0.1', '1.78.1.1', '34', '6.33.5', '1.78.1'),
];

// URL-safe base64 with its '=' padding, as buf.build's RECORD files have it.
const recordHash = (b: Buffer) => createHash('sha256').update(b).digest('base64').replaceAll('+', '-').replaceAll('/', '_');
const code = (entries: { path: string; data: Buffer }[]) =>
  entries.filter((e) => !e.path.includes('.dist-info/') && !e.path.endsWith('/py.typed')).map((e) => ({ path: e.path, content: e.data }));

for (const w of WHEELS) {
  const name = `acme-${w.t.module}-${w.plugin.replace('/', '-')}`;
  const file = `${name}${w.set.id === 'current' ? '' : `.${w.set.id}`}.whl`;
  test(`wheel ${name} (${w.set.id} set): the layout, and the snapshot rebuilt byte for byte`, () => {
    const theirs = unzip(fixture(file));
    const ours = wheel(w.t, w.plugin, code(theirs), w.set);
    const info = `${name.replaceAll('-', '_')}-${w.version}.dist-info`;
    assert.equal(ours.name, name);
    assert.equal(ours.version, w.version);
    assert.equal(ours.filename, `${name.replaceAll('-', '_')}-${w.version}-py3-none-any.whl`);

    const mine = unzip(ours.body);
    const get = (p: string) => mine.find((e) => e.path === p)?.data.toString();
    assert.equal(get(`${info}/METADATA`), [
      'Metadata-Version: 2.4', `Name: ${name}`, `Version: ${w.version}`,
      `Summary: This package contains generated code for the protobuf module acme/${w.t.module} when generated with the plugin ${w.plugin}.`,
      'Requires-Python: >=3.10', ...w.requires.map((r) => `Requires-Dist: ${r}`), '',
    ].join('\n'));
    assert.equal(get(`${info}/WHEEL`), 'Wheel-Version: 1.0\nGenerator: Buf Python Repository\nRoot-Is-Purelib: true\nTag: py3-none-any\n');

    // The code, sorted (with a py.typed per top-level package in .pyi wheels), then METADATA, RECORD and WHEEL.
    const files = mine.slice(0, -3);
    assert.deepEqual(mine.slice(-3).map((e) => e.path), [`${info}/METADATA`, `${info}/RECORD`, `${info}/WHEEL`]);
    assert.deepEqual(files.map((e) => e.path), [...files.map((e) => e.path)].sort());
    assert.equal(files.some((e) => e.path === 'acme/py.typed'), w.plugin === 'protocolbuffers/pyi');
    // RECORD lists every other entry with its hash and size, in the order code, METADATA, WHEEL, then itself.
    const listed = [...files, mine.at(-3)!, mine.at(-1)!];
    assert.equal(get(`${info}/RECORD`), [...listed.map((e) => `${e.path},sha256=${recordHash(e.data)},${e.data.length}`), `${info}/RECORD,,`, ''].join('\n'));

    assert.deepEqual(mine.map((e) => e.path), theirs.map((e) => e.path), 'the snapshot: the same entries, in the same order');
    for (const [i, e] of theirs.entries()) assert.ok(mine[i]!.data.equals(e.data), `the snapshot: ${e.path} is byte-identical`);
  });
}

const PACKAGE_JSON = {
  common: {
    type: 'module', name: '@buf/acme_common.bufbuild_es', version: `2.17.0-${C}-0b5e2a1c9d4f.1`,
    description: `This package contains generated code for the protobuf module ${host}/acme/common:0b5e2a1c9d4f4e7a8c3b6d2e1f0a9b8c when generated with the plugin buf.build/bufbuild/es:v2.17.0 revision:1`,
    peerDependencies: { '@bufbuild/protobuf': '^2.17.0' },
  },
  orders: {
    type: 'module', name: '@buf/acme_orders.bufbuild_es', version: `2.17.0-${O}-7c1d3e5f2a4b.1`,
    description: `This package contains generated code for the protobuf module ${host}/acme/orders:7c1d3e5f2a4b4c6d8e0f1a2b3c4d5e6f when generated with the plugin buf.build/bufbuild/es:v2.17.0 revision:1`,
    dependencies: { '@buf/acme_common.bufbuild_es': `2.17.0-${C}-0b5e2a1c9d4f.1` },
    peerDependencies: { '@bufbuild/protobuf': '^2.17.0' },
  },
};

for (const t of [common, orders]) {
  const name = `acme-${t.module}-bufbuild-es`;
  test(`npm tarball ${name}: package.json, the tar headers, and the snapshot rebuilt byte for byte`, () => {
    const raw = fixture(`${name}.tgz`);
    const theirs = untar(raw);
    const files = theirs.filter((e) => e.path !== 'package/package.json').map((e) => ({ path: e.path.slice('package/'.length), content: e.data }));
    const ours = tarball(t, 'bufbuild/es', files);
    const expected = PACKAGE_JSON[t.module as keyof typeof PACKAGE_JSON];
    assert.equal(ours.filename, `acme_${t.module}.bufbuild_es-${expected.version}.tgz`);
    const mine = untar(ours.body);
    assert.equal(mine[0]!.path, 'package/package.json', 'package.json comes first');
    assert.equal(mine[0]!.data.toString(), JSON.stringify(expected, null, 2), 'package.json, its keys in this order');
    assert.ok(mine.slice(1).every((e) => e.path.startsWith('package/') && e.path.endsWith(e.path.endsWith('.d.ts') ? '_pb.d.ts' : '_pb.js')));

    // Every header as buf.build writes it: mode 644, uid, gid and mtime 0, a regular file, ustar "00", and devmajor and
    // devminor as octal zeros (yarn's extractor stops at the first header that leaves them empty).
    const tar = gunzipSync(ours.body);
    for (let p = 0, n = 0; n < mine.length; n++) {
      const h = tar.subarray(p, p + 512);
      const field = (o: number, len: number) => h.subarray(o, o + len).toString('latin1');
      assert.equal(field(0, 100).replace(/\0+$/, ''), mine[n]!.path);
      assert.deepEqual([field(100, 8), field(108, 8), field(116, 8), field(136, 12), field(156, 1), field(257, 6), field(263, 2), field(329, 8), field(337, 8)],
        ['0000644\0', '0000000\0', '0000000\0', '00000000000\0', '0', 'ustar\0', '00', '0000000\0', '0000000\0'], `${mine[n]!.path}'s header`);
      let sum = 0;
      for (const [i, b] of h.entries()) sum += i >= 148 && i < 156 ? 32 : b;
      assert.equal(parseInt(field(148, 7), 8), sum, `${mine[n]!.path}'s header checksum`);
      p += 512 + Math.ceil(mine[n]!.data.length / 512) * 512;
    }

    assert.ok(tar.equals(gunzipSync(raw)), 'the snapshot: the same tar, byte for byte');
  });
}
