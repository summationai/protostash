// What a path is (server/paths.ts, web/src/routes.ts): one classification for the page gate, the static branch, the
// mirror, and the same input on the server and in the browser (pagePath).
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { access, reservedPath, staticEligible } from './paths.ts';
import { commitHref, pagePath, route } from '../web/src/routes.ts';

const PAGES = ['/', '/tokens', '/tokens/', '/device', '/welcome', '/agents', '/agents/consent', '/agents/approve/abc', '/acme/common', '/acme/common/',
  '/acme/common/history', '/acme/common/install', '/acme/common/commits/main', '/acme/common/commits/v1.2/files/a/b.proto'];
const NOT_PAGES = ['/nothing', '/acme', '/a/b/c/d', '/acme/common/files', '/Acme/common', '/acme/com.mon', '/admin', '/dashboard/x', '/gen/x.txt',
  '/build/pages.json', '/.well-known/x', '/robots.txt', '/assets/index-x.js', '/icon.svg'];
// Owners may take these names (tokens.ts OWNER), so their module pages stay pages, as on origin/main. Each family's own
// routes in app.ts answer first; only the static branch refuses the whole prefix.
const OWNER_PAGES = ['/build/common', '/oauth/common', '/oauth2/common', '/auth/common', '/mcp/common', '/dist/common'];

test('every page the UI routes is a page; anything else is no page', () => {
  for (const p of PAGES) assert.equal(access(p), 'page', p);
  for (const p of NOT_PAGES) assert.equal(access(p), 'not-found', p);
  for (const p of OWNER_PAGES) assert.equal(access(p), 'page', p);
});

test('the server and the browser read a path the same way: the raw path, each captured value decoded once', () => {
  // The server's gate: access(pagePath(raw request path)); the Shell: route(pagePath(location.pathname)). Same input.
  // An encoded spelling of a page is no page on either side (the server's 404, the client's "missing").
  for (const raw of ['/%74okens', '/%61cme/common', '/%61gents/%63onsent']) {
    assert.equal(access(pagePath(raw)), 'not-found', raw);
    assert.equal(route(pagePath(raw)).page, 'missing', raw);
  }
  // A commit label that holds an escape: the link to the literal label `release%2Fqa` encodes it once more, and the
  // page looks up exactly that label (decoded once, never twice).
  const label = route(pagePath('/acme/common/commits/release%252Fqa/files/a%20b.proto'));
  assert.deepEqual(label, { page: 'module', org: 'acme', name: 'common', tab: 'files', ref: 'release%2Fqa', file: 'a b.proto' });
  const ref = (raw: string) => { const r = route(pagePath(raw)); return r.page === 'module' ? r.ref : null; };
  assert.equal(ref('/acme/common/commits/v%31'), 'v1');
  // A malformed escape in a label is shown as typed, never thrown during render.
  assert.equal(ref('/acme/common/commits/%E0%A4%A'), '%E0%A4%A');
  assert.equal(pagePath('/tokens/'), '/tokens');
});

test('the links the UI builds round-trip: any label or file path comes back as itself', () => {
  for (const [ref, file] of [['release%2Fqa', undefined], ['release/qa', 'a b/c%.proto'], ['main', 'dir/x.proto'], ['v1.2', '100%/é.proto']] as const) {
    // As the browser reads the link: through URL parsing, which normalizes the path.
    const href = new URL(commitHref('acme', 'common', ref, file), 'http://protostash.test').pathname;
    assert.equal(access(pagePath(href)), 'page', href);
    assert.deepEqual(route(pagePath(href)), { page: 'module', org: 'acme', name: 'common', tab: 'files', ref, file: file ?? null }, href);
  }
});

test('the static branch looks up only files no page, server path or reserved name can claim', () => {
  for (const p of ['/assets/index-x.js', '/assets/index-x.css', '/icon.svg', '/extra.txt']) assert.ok(staticEligible(p), p);
  for (const p of [...PAGES, '/index.html', '/INDEX.HTML', '/a/index.html', '/about.html', '/about.HTM', '/x.xhtml', '/.hidden', '/assets/.x', '/robots.txt', '/LLMS.TXT',
    '/agents.md', '/build/pages.json', '/build/x.js', '/oauth2/x.js', '/gen/x.txt', '/api/x.js', '/admin/x.js', '/a%2fb.js', '/a\\b.js', '/x/', '//x.js']) {
    assert.ok(!staticEligible(p), p);
  }
  assert.equal(reservedPath('/Robots.TXT/'), 'robots.txt');
  assert.equal(reservedPath('/x/robots.txt'), null);
});

test('web/public holds no discovery file: the server always generates them', () => {
  for (const name of readdirSync(new URL('../web/public/', import.meta.url), { recursive: true }) as string[]) {
    assert.ok(!/(^|\/)(robots\.txt|sitemap\.xml|llms\.txt|agents\.md)$/i.test(name), name);
  }
});

