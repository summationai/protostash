// Buf's b5 module digest, ported from bufbuild/buf v1.75.0 (private/bufpkg/bufmodule/digest.go, private/pkg/cas).
// The buf CLI checks the digest our Upload returns, so this must match Buf byte for byte.
//
//   file line   = "shake256:" + hex(SHAKE256-512(content)) + "  " + path
//   manifest    = file lines sorted by path, each ending in "\n"
//   files       = "shake256:" + hex(SHAKE256-512(manifest))
//   b5          = "b5:" + hex(SHAKE256-512([files, ...sorted dep b5 strings].join("\n")))
//
// Only module files count: *.proto, LICENSE, and the first of buf.md / README.md / README.markdown that exists.
import { createHash } from 'node:crypto';

export type ModuleFile = { path: string; content: Uint8Array };

const DOC_PATHS = ['buf.md', 'README.md', 'README.markdown'];

function shake256Hex(data: Uint8Array | string): string {
  return createHash('shake256', { outputLength: 64 }).update(data).digest('hex');
}

// The files Buf counts as part of a module, in the order the manifest lists them.
export function moduleFiles(files: ModuleFile[]): ModuleFile[] {
  const byPath = new Map(files.map((f) => [f.path, f]));
  const doc = DOC_PATHS.find((p) => byPath.has(p));
  return files
    .filter((f) => f.path.endsWith('.proto') || f.path === 'LICENSE' || f.path === doc)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export function filesDigest(files: ModuleFile[]): string {
  let manifest = '';
  let last = '';
  for (const f of moduleFiles(files)) {
    if (f.path === last) throw new Error(`duplicate path in module: ${f.path}`);
    last = f.path;
    manifest += `shake256:${shake256Hex(f.content)}  ${f.path}\n`;
  }
  return `shake256:${shake256Hex(manifest)}`;
}

// depDigests are the dependencies' own b5 strings ("b5:<hex>"); their order doesn't matter.
export function b5Digest(files: ModuleFile[], depDigests: string[] = []): string {
  for (const d of depDigests) if (!/^b5:[0-9a-f]{128}$/.test(d)) throw new Error(`not a b5 digest: ${d}`);
  const parts = [filesDigest(files), ...[...depDigests].sort()];
  return `b5:${shake256Hex(parts.join('\n'))}`;
}

// The raw 64 bytes of a b5 string, as the registry API carries them (Digest.value).
export function b5Bytes(digest: string): Uint8Array {
  if (!/^b5:[0-9a-f]{128}$/.test(digest)) throw new Error(`not a b5 digest: ${digest}`);
  return Buffer.from(digest.slice(3), 'hex');
}
