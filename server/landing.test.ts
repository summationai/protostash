// The plain signed-out page at /, pageGate behavior, admin-path 404s, and GET /agents.md.
// Runs against a throwaway local Postgres (skipped without one for session-backed checks).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { PRODUCT_NAME } from '../web/src/brand.ts';

const db = `bsr_landing_${process.pid}`;
const pg = spawnSync('createdb', [db], { encoding: 'utf8' }).status === 0;
if (pg) for (const file of readdirSync(new URL('../migrations/', import.meta.url)).sort()) {
  const r = spawnSync('psql', ['-q', '-v', 'ON_ERROR_STOP=1', '-d', db, '-f', new URL(`../migrations/${file}`, import.meta.url).pathname], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}
process.env.DATABASE_URL = pg ? `postgres://localhost/${db}` : 'postgres://test@127.0.0.1:9/test';
process.env.AGC_AUTH_URL ||= 'http://127.0.0.1:9';
process.env.AGC_AUTH_TOKEN ||= 'test-token-not-a-secret';

const { app } = await import('./app.ts');
const { pool } = await import('./db.ts');
const { pageGate, renderPageHtml } = await import('./registry/pages.ts');

after(async () => { await pool.end(); if (pg) spawnSync('dropdb', ['--if-exists', db]); });

const skip = !pg && 'no local Postgres (createdb failed)';
const indexHtml = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');

async function sessionCookie(id: string, role: string | null) {
  await pool.query('INSERT INTO users (id, email, role) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET role = $3', [id, `${id.slice(-4)}@example.test`, role]);
  const raw = randomBytes(32).toString('base64url');
  await pool.query("INSERT INTO sessions (token_hash, user_id, expires_at, checked_at) VALUES ($1, $2, now() + interval '1 hour', now())", [createHash('sha256').update(raw).digest('hex'), id]);
  return `__Host-session=${raw}`;
}

test('GET /agents.md answers 200 text/markdown without sign-in and includes brand, copy steps, and usage steps', async () => {
  const res = await app.request('/agents.md', { headers: { host: 'proto.example.test' } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/markdown\b/i);
  const body = await res.text();
  assert.ok(body.includes(PRODUCT_NAME), 'includes PRODUCT_NAME');
  assert.match(body, /## 1\. Get a registry\n\n\[Deploy on agent\.cloud\]\(https:\/\/protostash\.agent\.cloud\/new\).*\$25 a month/);
  assert.match(body, /## 5\. Host your own copy \(requires an agent\.cloud account\)\n\nAgent\.cloud sign-up is invite-only/);
  assert.ok(body.includes('REGISTRY_ADMINS'), 'says how a copy names its admins');
  assert.ok(body.includes('agc init --bring'), 'includes Making a copy init step');
  assert.ok(body.includes('agc ship'), 'includes ship step');
  assert.ok(body.includes('buf push --create'), 'includes push snippet');
  assert.match(body, /## 4\. Move from buf\.build: copy the versions you pin/);
  for (const step of ['node scripts/copy-from-bsr.ts ../service-a/uv.lock', '--check', 'export BSR_URL=https://proto.example.test BSR_TOKEN=',
    'https://proto.example.test/gen/parity', 'UV_INDEX_PROTOSTASH_PASSWORD']) assert.ok(body.includes(step), `move from buf.build: ${step}`);
  for (const snippet of [
    'https://proto.example.test/auth/sign-in?return_to=/',
    'buf registry login proto.example.test\n',
    'https://proto.example.test/device',
    'https://proto.example.test/tokens',
    'buf registry login proto.example.test --prompt',
    'name: proto.example.test/<owner>/hello',
    'url = "https://proto.example.test/gen/python"',
    'pip install --extra-index-url https://proto.example.test/gen/python',
    '@buf:registry=https://proto.example.test/gen/npm/v1/',
    '//proto.example.test/gen/npm/v1/:_authToken=',
    'npmRegistryServer: "https://proto.example.test/gen/npm/v1/"',
  ]) {
    assert.ok(body.includes(snippet), `uses the request host in ${snippet.trim()}`);
  }
});

test('admin-looking paths still answer 404 JSON', async () => {
  for (const p of ['/admin', '/internal', '/debug', '/_debug', '/manage', '/dashboard']) {
    const res = await app.request(p);
    assert.equal(res.status, 404, `${p} should be 404`);
  }
});

test('pageGate: signed-out GET / serves the plain page (200, data-auth=out, the registry\u2019s name); other pages redirect 302 to sign-in', async () => {
  const home = await pageGate('/', null);
  assert.ok(home.response === null);
  assert.equal(home.signedIn, false);
  // The owner in module paths, from the one organization; without a database, the app's name stands in.
  const name = pg ? (await pool.query<{ name: string }>('SELECT name FROM orgs')).rows[0]!.name : (await import('./mcp/app-name.ts')).APP_NAME;
  assert.equal(home.registry, name);
  const html = renderPageHtml(indexHtml, home.signedIn, home.registry);
  assert.ok(html.includes('data-auth="out"'));
  assert.ok(html.includes(`data-registry="${name}"`));
  assert.ok(html.includes(`<title>${PRODUCT_NAME}</title>`));
  // The name is escaped, and a `$` in it isn't read as a replacement pattern.
  assert.ok(renderPageHtml(indexHtml, false, '<a $& "b">').includes('data-registry="&#60;a $&#38; &#34;b&#34;&#62;"'));
  // A mirror's 404 marks the root however its id is written, as the build reads it (readable.ts ID_ROOT).
  for (const root of ['<div id="root"></div>', '<div id = "root"></div>', "<div class=x id='root'></div>"]) {
    assert.match(renderPageHtml(`<html lang="en"><body>${root}</body></html>`, false, undefined, true), /<div[^>]*root[^>]* data-page="not-found">/, root);
  }
  // Signed in, the name isn't stamped: the registry's pages fetch what they show.
  assert.ok(!renderPageHtml(indexHtml, true, 'acme').includes('data-registry'));

  const homeQuery = await pageGate('/?ref=docs', null);
  assert.ok(homeQuery.response === null);
  assert.equal(homeQuery.signedIn, false);

  const tokens = await pageGate('/tokens', null);
  assert.ok(tokens.response);
  assert.equal(tokens.response.status, 302);
  assert.equal(tokens.response.headers.get('location'), '/auth/sign-in?return_to=%2Ftokens');

  const mod = await pageGate('/acme/common', null);
  assert.ok(mod.response);
  assert.equal(mod.response.status, 302);
  assert.equal(mod.response.headers.get('location'), '/auth/sign-in?return_to=%2Facme%2Fcommon');
});

// The page's words are checked in the real build's HTML (readable.test.ts). Here: nothing else in the UI sells anything.
test('no landing page or Deploy button left in the UI', () => {
  assert.ok(!existsSync(new URL('../web/src/Landing.tsx', import.meta.url)), 'the landing page is gone');
  for (const file of readdirSync(new URL('../web/src/', import.meta.url), { recursive: true }) as string[]) {
    if (!/\.(tsx?|css|svg|html)$/.test(file)) continue;
    const text = readFileSync(new URL(`../web/src/${file}`, import.meta.url), 'utf8');
    assert.ok(!/Deploy on agent\.cloud|agent\.cloud\/new|pricing/i.test(text), `${file} has no marketing`);
  }
});

test('pageGate: a path that is no page\u2019s shape is not-found for anyone, before any sign-in; a page\u2019s shape is not', async () => {
  for (const p of ['/nothing', '/acme', '/a/b/c/d', '/robots.txt', '/%E0%A4%A', '/%74okens', '/%61cme/common']) {
    const r = await pageGate(p, null);
    assert.equal(r.response, null, p);
    assert.equal(r.response === null && r.notFound, true, p);
  }
  for (const p of ['/tokens', '/device', '/welcome', '/agents', '/agents/consent', '/acme/common', '/acme/common/history', '/acme/common/commits/v1/files/a/b.proto', '/acme/common/commits/release%252Fqa']) {
    const r = await pageGate(p, null);
    assert.equal(r.response?.status, 302, p);
  }
});

test('pageGate: signed-in member gets data-auth=in at /; signed-in non-member gets 403 no-access', { skip }, async () => {
  const memberCookie = await sessionCookie('00000000-0000-4000-8000-0000000000b1', 'member');
  const memberHome = await pageGate('/', memberCookie);
  assert.equal(memberHome.response, null);
  assert.equal(memberHome.signedIn, true);
  assert.ok(renderPageHtml(indexHtml, memberHome.signedIn).includes('data-auth="in"'));

  const outsiderCookie = await sessionCookie('00000000-0000-4000-8000-0000000000b2', null);
  const outsiderHome = await pageGate('/', outsiderCookie);
  assert.ok(outsiderHome.response);
  assert.equal(outsiderHome.response.status, 403);
  assert.match(await outsiderHome.response.text(), /No access to this registry/);
});
