// REGISTRY_SUSPENDED=read (registry/suspend.ts): the registry goes read-only. buf's reads and the package feeds keep
// working; pushes, module creation, the pages' API's changes, redeeming a device grant approved before the switch, and
// agents over MCP with their OAuth are refused, each in its own surface's shape and with a message that says why.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { suspendedApp } from './test/suspend.ts';

const s = await suspendedApp('read');
const { skip } = s;
const READ_ONLY = /This registry is read-only/;

test('read: health answers', async () => {
  assert.equal((await s.app.request('/api/health')).status, 200);
});

test('read: buf reads work with any token; a push and a module creation are refused with failed_precondition', { skip }, async () => {
  for (const scope of ['read', 'write', 'admin'] as const) {
    const me = await s.rpc('buf.alpha.registry.v1alpha1.AuthnService/GetCurrentUser', s.tokens[scope]);
    assert.equal(me.status, 200, `${scope}: ${await me.clone().text()}`);
  }
  const mods = await s.rpc('buf.registry.module.v1.ModuleService/GetModules', s.tokens.read, { moduleRefs: [{ name: { owner: s.org.name, module: 'common' } }] });
  assert.equal(mods.status, 200, await mods.clone().text());
  assert.equal((await mods.json() as { modules: { name: string }[] }).modules[0]!.name, 'common');

  const push = await s.rpc('buf.registry.module.v1.UploadService/Upload', s.tokens.write);
  assert.equal(push.status, 412);
  const body = await push.json() as { code: string; message: string };
  assert.equal(body.code, 'failed_precondition');
  assert.match(body.message, READ_ONLY);
  const create = await s.rpc('buf.registry.module.v1.ModuleService/CreateModules', s.tokens.admin, { values: [{ ownerRef: { name: s.org.name }, name: 'orders' }] });
  assert.equal(create.status, 412);
  assert.match((await create.json() as { message: string }).message, READ_ONLY);
  assert.equal(await s.count("modules WHERE name = 'orders'"), 0);
  // A bad token still hears it's bad: the token is checked before the switch.
  const bad = await s.rpc('buf.registry.module.v1.UploadService/Upload', 'sbr_nope');
  assert.equal((await bad.json() as { code: string }).code, 'unauthenticated');
});

const register = (body: string) => s.app.request('/oauth2/device/registration', { method: 'POST', headers: { 'content-type': 'application/json' }, body });

test('read: device registration requires a JSON object and preserves the CLI response', async () => {
  for (const input of ['null', '1', '"x"', '[]', '{', '']) {
    const res = await register(input);
    assert.equal(res.status, 400, JSON.stringify(input));
    const { error, error_description } = await res.json() as { error: string; error_description: string };
    assert.equal(error, 'invalid_client_metadata');
    assert.ok(error_description);
  }
  for (const input of ['{}', '{"client_name":"buf"}']) {
    const res = await register(input);
    assert.equal(res.status, 200);
    const { client_id, client_id_issued_at } = await res.json() as { client_id: string; client_id_issued_at: number };
    assert.match(client_id, /^bsr_[0-9a-f]{24}$/);
    assert.ok(Number.isInteger(client_id_issued_at));
  }
});

test('read: a device grant approved before the switch isn’t redeemed, and stays approved', { skip }, async () => {
  const res = await s.form('/oauth2/device/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: s.approvedCode });
  assert.equal(res.status, 400);
  const body = await res.json() as { error: string; error_description: string };
  assert.equal(body.error, 'access_denied');
  assert.match(body.error_description, READ_ONLY);
  assert.equal((await s.pool.query("SELECT status FROM device_grants WHERE user_code = 'BCDF-GHJK'")).rows[0].status, 'approved');
  assert.equal(await s.count('tokens'), 3, 'no token minted');
  // buf registry login gets no new grant either: registering writes nothing and answers, asking for a grant (a row) is
  // refused before any insert.
  const reg = await register('{}');
  assert.equal(reg.status, 200);
  const grants = await s.count('device_grants');
  const asked = await s.form('/oauth2/device/authorization', { client_id: (await reg.json() as { client_id: string }).client_id });
  assert.equal(asked.status, 423);
  const refused = await asked.json() as { error: string; error_description: string };
  assert.equal(refused.error, 'access_denied');
  assert.match(refused.error_description, READ_ONLY);
  assert.equal(await s.count('device_grants'), grants, 'no grant written');
});

test('read: the package feeds work', { skip }, async () => {
  const py = await s.basic('/gen/python/acme-common-protocolbuffers-python/', s.tokens.read);
  assert.equal(py.status, 200);
  assert.match(await py.text(), /acme_common_protocolbuffers_python-1\.0\.0-py3-none-any\.whl/);
  const npm = await s.basic('/gen/npm/v1/@buf%2facme_common.bufbuild_es', s.tokens.read);
  assert.equal(npm.status, 200);
  assert.equal((await npm.json() as { 'dist-tags': { latest: string } })['dist-tags'].latest, '1.0.0');
});

test('read: the pages’ API answers its GETs and refuses its changes; device approval is refused', { skip }, async () => {
  for (const path of ['/api/me', '/api/tokens', '/api/modules', '/api/modules/common', '/api/device/LMNP-QRST']) {
    assert.equal((await s.page('GET', path, s.owner)).status, 200, path);
  }
  const made = await s.page('POST', '/api/tokens', s.owner, { name: 'ci', scope: 'read' });
  assert.equal(made.status, 403);
  const madeErr = (await made.json() as { error: { code: string; message: string } }).error;
  assert.equal(madeErr.code, 'read_only');
  assert.match(madeErr.message, READ_ONLY);
  const revoked = await s.page('DELETE', `/api/tokens/${s.tokenId}`, s.owner);
  assert.equal(revoked.status, 403);
  assert.equal(await s.count('tokens WHERE revoked_at IS NULL'), 3, 'nothing made or revoked');

  const decided = await s.page('POST', '/api/device/decide', s.member, { code: 'LMNP-QRST', approve: true });
  assert.equal(decided.status, 403);
  assert.match((await decided.json() as { error: { message: string } }).error.message, READ_ONLY);
  assert.equal((await s.pool.query("SELECT status FROM device_grants WHERE user_code = 'LMNP-QRST'")).rows[0].status, 'pending');
  // Signed out is still 401 first: the switch never tells a stranger more than sign-in does.
  assert.equal((await s.app.request('/api/tokens', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: '{}' })).status, 401);
});

test('read: MCP tools, OAuth (a refresh included) and its metadata are refused outright', { skip }, async () => {
  const tool = await s.mcp('any-token');
  assert.equal(tool.status, 403);
  assert.match((await tool.json() as { error: { message: string } }).error.message, READ_ONLY);
  const refresh = await s.form('/oauth/token', { grant_type: 'refresh_token', refresh_token: 'mr1.x', client_id: 'c' });
  assert.equal(refresh.status, 400);
  assert.match((await refresh.json() as { error_description: string }).error_description, READ_ONLY);
  const reg = await s.app.request('/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json', host: 'localhost' }, body: JSON.stringify({ redirect_uris: ['http://127.0.0.1:1/cb'] }) });
  assert.equal(reg.status, 400);
  assert.match(await reg.text(), /read-only/);
  for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/mcp/agents/badge']) {
    const res = await s.app.request(path, { headers: { host: 'localhost' } });
    assert.equal(res.status, 403, path);
    assert.equal((await res.json() as { error: { code: string } }).error.code, 'read_only', path);
  }
  assert.equal(await s.count('mcp_grants'), 0);
  // The tool catalog agent.cloud reads for a ship's receipt stays readable (only to the app's own AGC_AUTH_TOKEN).
  assert.equal((await s.app.request('/mcp/manifest', { headers: { authorization: `Bearer ${process.env.AGC_AUTH_TOKEN}` } })).status, 200);
});

test('read: the /gen admin routes refuse a good admin token with 403 read_only, and a bad token still with 401', { skip }, async () => {
  const admin = { host: 'localhost', authorization: `Bearer ${s.tokens.admin}` };
  for (const [method, path] of [['GET', '/gen/usage'], ['GET', '/gen/parity'], ['POST', '/gen/parity/run'], ['PUT', '/gen/copy/python/x.whl']] as const) {
    const res = await s.app.request(path, { method, headers: admin, ...(method === 'PUT' ? { body: 'x' } : {}) });
    assert.equal(res.status, 403, `${method} ${path}`);
    const err = (await res.json() as { error: { code: string; message: string } }).error;
    assert.equal(err.code, 'read_only', `${method} ${path}`);
    assert.match(err.message, READ_ONLY);
    const bad = await s.app.request(path, { method, headers: { host: 'localhost', authorization: 'Bearer sbr_not-a-token' }, ...(method === 'PUT' ? { body: 'x' } : {}) });
    assert.equal(bad.status, 401, `${method} ${path} with a bad token`);
    const narrow = await s.app.request(path, { method, headers: { host: 'localhost', authorization: `Bearer ${s.tokens.read}` }, ...(method === 'PUT' ? { body: 'x' } : {}) });
    assert.equal(narrow.status, 401, `${method} ${path} with a read token: its scope, not the switch`);
    assert.doesNotMatch(await narrow.text(), READ_ONLY);
  }
});
