// The registry's pure pieces: which files a .proto imports (a push's dependency inference), and how a token arrives.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://test@127.0.0.1:9/test'; // db.ts needs one; nothing here connects
const { importsOf } = await import('./registry/service.ts');
const { tokenFrom } = await import('./registry/tokens.ts');

const enc = (s: string) => new TextEncoder().encode(s);

test('imports: plain, public and weak count; commented-out ones don’t', () => {
  const src = `syntax = "proto3";
import "a/one.proto";
import public "b/two.proto";
  import weak "c/three.proto";
// import "d/not.proto";
/* import "e/not.proto"; */
message M {}`;
  assert.deepEqual(importsOf(enc(src)), ['a/one.proto', 'b/two.proto', 'c/three.proto']);
});

test('tokens: Bearer as the buf CLI sends it, Basic as pip and uv send it (any user name), nothing else', () => {
  assert.equal(tokenFrom('Bearer sbr_abc'), 'sbr_abc');
  assert.equal(tokenFrom(`Basic ${Buffer.from('anyone:sbr_xyz').toString('base64')}`), 'sbr_xyz');
  assert.equal(tokenFrom(`Basic ${Buffer.from('no-colon').toString('base64')}`), null);
  assert.equal(tokenFrom('Token sbr_abc'), null);
  assert.equal(tokenFrom(undefined), null);
});

test('npm packages import dependency modules from their own package, as buf.build\u2019s do', async () => {
  const { esRewriteOptions } = await import('./registry/toolchain.ts');
  assert.deepEqual(esRewriteOptions([{ proto: 'acme/common/v1/money.proto', pkg: '@buf/acme_common.bufbuild_es' }]),
    ['--es_opt=rewrite_imports=./acme/common/v1/money_pb.js:@buf/acme_common.bufbuild_es']);
});
