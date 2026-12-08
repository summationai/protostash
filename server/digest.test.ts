// b5 digests must equal what the buf CLI computes for the same files, or it rejects our pushes.
// The fixtures are two invented modules: common, and orders, which imports common. Each carries a README.md, which Buf
// counts as the module's doc file.
//
// The expected values are not buf.build's answers (these modules were never pushed there). They were computed by the
// stock buf CLI (v1.64), offline, with scripts/b5-from-buf-cli.sh: it puts each module in a throwaway buf cache and
// lists it in buf.lock with a wrong digest, and buf names the digest it computed itself when it refuses it. On the
// fixtures these replaced, that method reproduced buf.build's own digests exactly, a module with a dependency included.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { b5Bytes, b5Digest, type ModuleFile } from './registry/digest.ts';

const FIXTURES = new URL('../test/fixtures/b5/', import.meta.url).pathname;

function load(dir: string): ModuleFile[] {
  const root = join(FIXTURES, dir);
  const out: ModuleFile[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push({ path: relative(root, p), content: readFileSync(p) });
    }
  };
  walk(root);
  return out;
}

const COMMON = 'b5:caa08078ed01ce2fe6bb833e1a60a4f41b09cd9d608b86c3a8b3051b0985c189ff8668d411e51a1094a872915cca5c0b40b2308ee711854e70ed20276e531927';
const ORDERS = 'b5:03f75707cbdc159ae48004c12f78003006f5621913fa600b9e8d8c5b28f95dd36328d964c6135cc736e40966797fe5e351c01f735481dd0d9bc7cadb6d28f4af';

test('b5 of a module with no dependencies matches the buf CLI (common)', () => {
  assert.equal(b5Digest(load('common')), COMMON);
});

test('b5 of a module with a dependency matches the buf CLI (orders on common)', () => {
  assert.equal(b5Digest(load('orders'), [COMMON]), ORDERS);
  assert.notEqual(b5Digest(load('orders')), ORDERS, 'the dependency is part of the digest');
});

test('files outside a module do not change its digest, and file order does not either', () => {
  const files = load('common');
  const extra = [...files].reverse().concat({ path: 'notes.txt', content: Buffer.from('ignored') });
  assert.equal(b5Digest(extra), COMMON);
});

test('a changed byte changes the digest', () => {
  const files = load('common');
  files[0] = { ...files[0], content: Buffer.concat([files[0].content, Buffer.from('\n')]) };
  assert.notEqual(b5Digest(files), COMMON);
});

test('the wire form is the 64 raw bytes', () => {
  assert.equal(Buffer.from(b5Bytes(COMMON)).toString('base64'), 'yqCAeO0Bzi/mu4M+GmCk9BsJzZ1gi4bDqLMFGwmFwYn/hmjUEeUaEJSocpFcylwLQLIwjucRhU5w7SAnblMZJw==');
});
