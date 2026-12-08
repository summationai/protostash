// REGISTRY_SUSPENDED=all (registry/suspend.ts): every request but health, sign-in and the signed-out page is refused with
// "This registry is suspended", registry tokens of every scope included. And a value that isn't a setting stops the
// process at start, with what it takes on the last line.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { suspendedApp } from './test/suspend.ts';

const s = await suspendedApp('all');
const { skip } = s;
const SUSPENDED = /This registry is suspended/;
const { pageGate } = await import('./registry/pages.ts');

test('all: health, sign-in, the signed-out page and its files stay reachable', async () => {
  assert.equal((await s.app.request('/api/health')).status, 200);
  assert.equal((await s.app.request('/agents.md', { headers: { host: 'localhost' } })).status, 200);
  const signIn = await s.app.request('/auth/sign-in?return_to=/', { headers: { host: 'localhost' } });
  assert.equal(signIn.status, 302);
  assert.ok(signIn.headers.get('location')!.startsWith(`${process.env.AGC_AUTH_URL}/authorize?`), signIn.headers.get('location')!);
  // / is the signed-out page without asking /api/me (refused), whoever asks; any other page is refused.
  const home = await pageGate('/', null);
  assert.equal(home.response, null);
  assert.equal((home as { signedIn: boolean }).signedIn, false);
  const other = await pageGate('/tokens', null);
  assert.equal(other.response?.status, 423);
  assert.match(await other.response!.text(), SUSPENDED);
  // The UI's files pass the switch (here, with no web/dist mounted, they fall through to no route).
  for (const path of ['/', '/icon.svg', '/assets/index.js']) assert.notEqual((await s.app.request(path)).status, 423, path);
});

test('all: sign-in and sign-out still work for a signed-in person', { skip }, async () => {
  const out = await s.page('POST', '/auth/sign-out', s.member, {});
  assert.notEqual(out.status, 423, await out.clone().text());
  assert.doesNotMatch(await out.text(), SUSPENDED);
  const home = await pageGate('/', s.owner);
  assert.equal(home.response, null);
  assert.equal((home as { signedIn: boolean }).signedIn, false, 'signed out, whoever asks: /api/me is refused');
});

test('all: every registry token is refused, on buf’s API and the package feeds', { skip }, async () => {
  for (const scope of ['read', 'write', 'admin'] as const) {
    const me = await s.rpc('buf.alpha.registry.v1alpha1.AuthnService/GetCurrentUser', s.tokens[scope]);
    assert.equal(me.status, 412, scope);
    const body = await me.json() as { code: string; message: string };
    assert.equal(body.code, 'failed_precondition', scope);
    assert.match(body.message, SUSPENDED, scope);
    const py = await s.basic('/gen/python/acme-common-protocolbuffers-python/', s.tokens[scope]);
    assert.equal(py.status, 423, scope);
    assert.match(await py.text(), SUSPENDED, scope);
    const npm = await s.basic('/gen/npm/v1/@buf%2facme_common.bufbuild_es', s.tokens[scope]);
    assert.equal(npm.status, 423, scope);
    const usage = await s.basic('/gen/usage', s.tokens[scope]);
    assert.equal(usage.status, 423, scope);
  }
  assert.equal((await s.rpc('buf.registry.module.v1.UploadService/Upload', s.tokens.write)).status, 412);
  assert.equal(await s.count('tokens WHERE last_used_at IS NOT NULL'), 0, 'refused before any token was even looked up');
});

test('all: the pages’ API refuses its GETs and its changes, /api/me included; device approval and redemption too', { skip }, async () => {
  for (const [method, path, body] of [['GET', '/api/me'], ['GET', '/api/tokens'], ['GET', '/api/modules'], ['GET', '/api/device/LMNP-QRST'], ['GET', '/api/welcome'],
    ['POST', '/api/tokens', { name: 'ci', scope: 'read' }], ['DELETE', `/api/tokens/${s.tokenId}`], ['POST', '/api/device/decide', { code: 'LMNP-QRST', approve: true }]] as const) {
    const res = await s.page(method, path, s.owner, body);
    assert.equal(res.status, 423, `${method} ${path}`);
    const err = (await res.json() as { error: { code: string; message: string } }).error;
    assert.equal(err.code, 'suspended', `${method} ${path}`);
    assert.match(err.message, SUSPENDED);
  }
  const redeem = await s.form('/oauth2/device/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: s.approvedCode });
  assert.equal(redeem.status, 423);
  assert.equal((await redeem.json() as { error: string }).error, 'access_denied');
  assert.deepEqual((await s.pool.query("SELECT user_code, status FROM device_grants ORDER BY user_code")).rows,
    [{ user_code: 'BCDF-GHJK', status: 'approved' }, { user_code: 'LMNP-QRST', status: 'pending' }]);
  assert.equal(await s.count('tokens'), 3);
});

test('all: MCP tools, OAuth refresh and their metadata are refused', { skip }, async () => {
  const tool = await s.mcp('any-token');
  assert.equal(tool.status, 423);
  assert.match((await tool.json() as { error: { message: string } }).error.message, SUSPENDED);
  const refresh = await s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'mr1.x', client_id: 'c' });
  assert.equal(refresh.status, 423);
  assert.match((await refresh.json() as { error_description: string }).error_description, SUSPENDED);
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/mcp/agents/badge', '/oauth/authorize']) assert.equal((await s.app.request(path)).status, 423, path);
});

test('a value that isn’t a setting stops the process at start, saying what it takes; unset, empty, "read" and "all" are settings', async () => {
  const { suspensionFrom } = await import('./registry/suspend.ts');
  assert.deepEqual([undefined, '', '  ', 'read', ' all '].map(suspensionFrom), [null, null, null, 'read', 'all']);
  for (const bad of ['READ', 'yes', 'true', 'write']) assert.throws(() => suspensionFrom(bad), /REGISTRY_SUSPENDED ".+" isn't a setting/);
  // The real start: the production server, which stops before it listens (or it would outlive the timeout).
  const r = spawnSync(process.execPath, ['server/main.ts'], {
    encoding: 'utf8', timeout: 20_000, cwd: new URL('..', import.meta.url).pathname, env: { ...process.env, PORT: '0', REGISTRY_SUSPENDED: 'readonly' } });
  assert.equal(r.status, 1, r.stderr);
  assert.doesNotMatch(r.stderr + r.stdout, /listening/);
  const last = JSON.parse(r.stderr.trim().split('\n').at(-1)!) as { level: string; msg: string };
  assert.equal(last.level, 'error');
  assert.match(last.msg, /REGISTRY_SUSPENDED "readonly" isn't a setting: leave it unset or empty, or set "read" \(read-only\) or "all"/);
});
