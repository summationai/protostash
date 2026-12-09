// The toolchain check: on start, the worker generates every plugin's output for the `common` test fixture (an invented
// module with no dependencies) and logs each file's SHA-256, so a broken or changed toolchain shows in the worker's
// first lines. No database, no network: it reads the fixture shipped in the image (the Dockerfile copies the repository).
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { log } from '../log.ts';
import type { ModuleFile } from './digest.ts';
import { generate, SETS, sha256, toolchainVersions } from './toolchain.ts';

async function load(root: string): Promise<ModuleFile[]> {
  const out: ModuleFile[] = [];
  for (const e of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (e.isFile()) out.push({ path: relative(root, join(e.parentPath, e.name)), content: await readFile(join(e.parentPath, e.name)) });
  }
  return out;
}

export async function selfTest() {
  log.info('toolchain', await toolchainVersions());
  const fixture = new URL('../../test/fixtures/b5/common/', import.meta.url).pathname;
  const started = Date.now();
  const files = await load(fixture);
  for (const set of SETS) {
    const out = await generate(files, [], set);
    for (const [plugin, generated] of Object.entries(out)) {
      log.info('toolchain self-test', { set: set.id, plugin, files: Object.fromEntries(generated.map((f) => [f.path, sha256(f.content)])) });
    }
  }
  log.info('toolchain self-test done', { ms: Date.now() - started });
}
