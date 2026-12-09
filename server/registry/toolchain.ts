// Generates SDK code for a module commit the way buf.build's remote plugins do, with the pinned toolchain in the image
// (Dockerfile). The module and its dependencies are compiled once with buf (its compiler sets json_name in the
// descriptors, which plain protoc doesn't, and the generated Python embeds them), then each plugin runs on that image.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import type { ModuleFile } from './digest.ts';

const run = promisify(execFile);
const root = () => process.env.BSR_TOOLCHAIN ?? '/opt/toolchain';
const tool = {
  buf: () => join(root(), 'buf'),
  es: () => join(root(), 'es/node_modules/.bin/protoc-gen-es'),
};

export type Plugin = 'protocolbuffers/python' | 'protocolbuffers/pyi' | 'grpc/python' | 'bufbuild/es';
export type PluginVersion = { version: string; revision: number };

// The plugin sets we serve, each named and versioned as on buf.build, and each generated with its own protoc and gRPC
// plugin. Every commit gets every set's packages (registry/sdk.ts); a consumer picks a set by the versions it pins, as
// with buf.build's plugin versions. `runtime` is what the set's generated code checks for at import: Python code from
// protoc v36.2 refuses a protobuf runtime older than 7.36.2, and v33.5's one older than 6.33.5, so each wheel requires
// that minimum (buf.build's own say protobuf>=3.20, which lets a resolver install a combination that can't import).
export type SdkSet = {
  id: 'current' | 'protobuf6';
  plugins: Partial<Record<Plugin, PluginVersion>>;
  protoc: string; // under the toolchain root
  grpcPython: string; // under the toolchain root
  runtime: { protobuf: string; grpcio: string };
};
export const SETS: readonly SdkSet[] = [
  {
    id: 'current',
    plugins: {
      'protocolbuffers/python': { version: '36.2.0', revision: 1 },
      'protocolbuffers/pyi': { version: '36.2.0', revision: 1 },
      'grpc/python': { version: '1.85.2', revision: 1 },
      'bufbuild/es': { version: '2.17.0', revision: 1 },
    },
    protoc: 'protoc/bin/protoc', grpcPython: 'grpc_python_plugin',
    runtime: { protobuf: '7.36.2', grpcio: '1.85.1' },
  },
  // For consumers on protobuf 6: buf.build's own pairing (grpc/python v1.78.1 builds on protocolbuffers/python v33.5).
  {
    id: 'protobuf6',
    plugins: {
      'protocolbuffers/python': { version: '33.5.0', revision: 1 },
      'protocolbuffers/pyi': { version: '33.5.0', revision: 1 },
      'grpc/python': { version: '1.78.1', revision: 1 },
    },
    protoc: 'protoc-33.5/bin/protoc', grpcPython: 'grpc_python_plugin_1_78_1',
    runtime: { protobuf: '6.33.5', grpcio: '1.78.1' },
  },
];
export const CURRENT = SETS[0]!;
// The current set's versions, by plugin: the latest packages, and what npm and the buf.build comparison use.
export const PLUGINS = CURRENT.plugins as Record<Plugin, PluginVersion>;
export const setPlugins = (set: SdkSet) => Object.keys(set.plugins) as Plugin[];

export type Generated = { path: string; content: Buffer };

// npm packages import a dependency module's files from that module's own package, as buf.build's do: protoc-gen-es
// rewrites `../../common/v1/money_pb.js` to `@buf/acme_common.bufbuild_es/acme/common/v1/money_pb.js`.
// One rewrite per dependency file; the pattern must start with "./" for protoc-gen-es to match it.
export type EsRewrite = { proto: string; pkg: string };
export const esRewriteOptions = (rewrites: EsRewrite[]) =>
  rewrites.map((r) => `--es_opt=rewrite_imports=./${r.proto.replace(/\.proto$/, '_pb.js')}:${r.pkg}`);

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

// Generates each of a set's plugins' output for the module's own .proto files, with that set's protoc and gRPC plugin;
// deps only resolve imports.
export async function generate(own: ModuleFile[], deps: ModuleFile[], set: SdkSet = CURRENT, esRewrites: EsRewrite[] = []): Promise<Partial<Record<Plugin, Generated[]>>> {
  const plugins = setPlugins(set);
  const protoc = join(root(), set.protoc), grpcPython = join(root(), set.grpcPython);
  const work = await mkdtemp(join(tmpdir(), 'bsr-gen-'));
  try {
    const src = join(work, 'src');
    for (const f of [...own, ...deps].filter((f) => f.path.endsWith('.proto'))) {
      await mkdir(dirname(join(src, f.path)), { recursive: true });
      await writeFile(join(src, f.path), f.content);
    }
    await writeFile(join(src, 'buf.yaml'), 'version: v2\n');
    const image = join(work, 'image.binpb');
    await run(tool.buf(), ['build', src, '-o', image], { env: { ...process.env, BUF_CACHE_DIR: join(work, 'cache') } });
    const targets = own.filter((f) => f.path.endsWith('.proto')).map((f) => f.path).sort();
    const out: Partial<Record<Plugin, Generated[]>> = {};
    for (const plugin of plugins) {
      const dest = join(work, 'out', plugin.replace('/', '_'));
      await mkdir(dest, { recursive: true });
      const args = [`--descriptor_set_in=${image}`];
      if (plugin === 'protocolbuffers/python') args.push(`--python_out=${dest}`);
      if (plugin === 'protocolbuffers/pyi') args.push(`--pyi_out=${dest}`);
      if (plugin === 'grpc/python') args.push(`--plugin=protoc-gen-grpc_python=${grpcPython}`, `--grpc_python_out=${dest}`);
      if (plugin === 'bufbuild/es') args.push(`--plugin=protoc-gen-es=${tool.es()}`, `--es_out=${dest}`, '--es_opt=import_extension=js', ...esRewriteOptions(esRewrites));
      await run(protoc, [...args, ...targets], { maxBuffer: 16 * 1024 * 1024 });
      out[plugin] = await Promise.all((await walk(dest)).sort().map(async (p) => ({ path: relative(dest, p), content: await readFile(p) })));
    }
    return out;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

// What the image's tools say they are, for the worker's startup line.
export async function toolchainVersions() {
  const v = async (cmd: string, args: string[]) => (await run(cmd, args).then((r) => (r.stdout || r.stderr).trim(), (e: Error) => `unavailable: ${e.message.split('\n')[0]}`));
  return {
    arch: process.arch,
    buf: await v(tool.buf(), ['--version']),
    ...Object.fromEntries(await Promise.all(SETS.map(async (set) => [set.id, {
      protoc: await v(join(root(), set.protoc), ['--version']),
      grpc_python_plugin: await readFile(join(root(), set.grpcPython)).then((b) => sha256(b), () => 'missing'),
    }]))),
    es: await v(tool.es(), ['--version']),
  };
}
