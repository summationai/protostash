// Readable pages (docs/plans/readable-pages.md): a real build in a temp copy of the app, with fixture files placed in
// web/dist between the UI build and the prerender (so they are in place for every later step), then the copy's production server
// (main.ts) started for real in each discovery mode. Needs a local Postgres (main.ts sets the registry's owner at start);
// skipped without one, as the other database tests are.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { appCopy, bundleCopies, buildUi, database, npmBuild, ok, prerender, session, start } from './test/built.ts';
import { staticEligible } from './paths.ts';

const db = database('bsr_readable');
// For the unit checks below, which import the app's modules into this process (the servers get their own environment).
process.env.DATABASE_URL ||= db?.url ?? 'postgres://test@127.0.0.1:9/test';
process.env.AGC_AUTH_URL ||= 'http://127.0.0.1:9';
process.env.AGC_AUTH_TOKEN ||= 'test-token-not-a-secret';
const skip = !db && 'no local Postgres (createdb failed)';
const copy = appCopy('protostash-readable');
after(copy.remove);
const dist = join(copy.dir, 'web/dist');
const SLOT = 'PROTOSTASHREGISTRYNAMESLOT';

// Files the static branch must never serve, and one it must, put in place before the prerender.
const fixtures: Record<string, string> = {
  'about.html': 'ABOUT', 'about.xhtml': 'ABOUT-X', 'example/index.html': 'EXAMPLE', '.hidden.txt': 'HIDDEN',
  'Robots.TXT': 'STATIC-ROBOTS', 'llms.txt': 'STATIC-LLMS', 'tokens': 'TOKENS-FILE', 'acme/common': 'MODULE-FILE', 'dashboard': 'DASHBOARD',
  'extra.txt': 'EXTRA', 'gen/x.txt': 'GEN-FILE',
};
let built: string[] = [];
before(() => {
  ok(buildUi(copy.dir), 'vite build');
  // What vite build itself wrote, before any fixture.
  built = readdirSync(dist, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => '/' + join(e.parentPath, e.name).slice(dist.length + 1));
  for (const [name, body] of Object.entries(fixtures)) {
    mkdirSync(join(dist, name, '..'), { recursive: true });
    writeFileSync(join(dist, name), body);
  }
  symlinkSync(join(copy.dir, 'agentcloud.toml'), join(dist, 'linked.txt'));
  ok(prerender(copy.dir), 'prerender');
});

type Bundle = { signedOut: { html: string; markdown: string }; notFound: string };
const bundle = () => JSON.parse(readFileSync(join(copy.dir, 'build/pages.json'), 'utf8')) as Bundle;

test('the build writes build/pages.json: the signed-out page and the 404 inside the root, the name as a slot, no AGENTS.md, nothing for search', () => {
  const b = bundle();
  assert.deepEqual(Object.keys(b).sort(), ['notFound', 'signedOut']); // no sitemap, llms.txt or robots allow-list: no registry is indexed
  assert.match(b.signedOut.html, new RegExp(`<div id="root" data-prerendered data-page="signed-out">.*<h1>${SLOT}</h1>.*href="/auth/sign-in\\?return_to=/".*href="/agents.md"`, 's'));
  assert.match(b.signedOut.html, /<title>protostash<\/title>/);
  assert.match(b.notFound, /<div id="root" data-prerendered data-page="not-found">.*<h1>Page not found<\/h1>/s);
  assert.equal(b.signedOut.markdown.split(SLOT).length, 2);
  assert.match(b.signedOut.markdown, /\[Sign in\]\(\/auth\/sign-in\?return_to=\/\) \[For coding agents: `\/agents\.md`\]\(\/agents\.md\)/);
  // The prerender never read agent.cloud's AGENTS.md (a root agents.md read opens it on macOS).
  for (const doc of [b.signedOut.html, b.signedOut.markdown]) assert.doesNotMatch(doc, /agent\.cloud runs this app|This app: the TypeScript stack/);
  // Nothing of the build is left in a served tree: no bundle or intermediate anywhere under web/dist, by any name.
  assert.deepEqual(bundleCopies(dist), []);
  assert.throws(() => readFileSync(join(copy.dir, 'build/.prerender/prerender.js')));
});

test('npm run build itself, the release command, writes build/pages.json and leaves nothing of it in web/dist', () => {
  const release = appCopy('protostash-readable-release');
  try {
    ok(npmBuild(release.dir), 'npm run build');
    const b = JSON.parse(readFileSync(join(release.dir, 'build/pages.json'), 'utf8')) as Bundle;
    assert.match(b.signedOut.html, /data-prerendered data-page="signed-out"/);
    // No copy of the bundle anywhere under web/dist, by content, whatever it's named.
    const dist = join(release.dir, 'web/dist');
    assert.deepEqual(bundleCopies(dist), []);
    // Negative control: a renamed copy, as a build mistake might publish one, is found.
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'assets/pages-a1b2c3.json'), readFileSync(join(release.dir, 'build/pages.json')));
    assert.deepEqual(bundleCopies(dist).map((f) => f.slice(dist.length)), ['/assets/pages-a1b2c3.json']);
    assert.deepEqual(readdirSync(join(release.dir, 'build')), ['pages.json']); // the SSR intermediates are removed
  } finally {
    release.remove();
  }
});

test('every file vite build writes but index.html is one the static branch serves', () => {
  assert.ok(built.length >= 3, built.join());
  for (const f of built) assert.equal(staticEligible(f), f !== '/index.html', f);
});

test('a build with a link in web/public fails: Vite would copy its target into web/dist as an ordinary file', () => {
  const linked = appCopy('protostash-readable-link');
  try {
    symlinkSync(join(linked.dir, 'agentcloud.toml'), join(linked.dir, 'web/public/manifest.txt'));
    const r = buildUi(linked.dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /web\/public\/manifest\.txt is a link or a special file/);
    assert.throws(() => readFileSync(join(linked.dir, 'web/dist/manifest.txt')));
  } finally {
    linked.remove();
  }
});

test('a build fails when web/public itself is a link (to build/, where a local build left pages.json)', () => {
  const linked = appCopy('protostash-readable-rootlink');
  try {
    mkdirSync(join(linked.dir, 'build'), { recursive: true });
    writeFileSync(join(linked.dir, 'build/pages.json'), '{"signedOut":"BUNDLE"}');
    rmSync(join(linked.dir, 'web/public'), { recursive: true });
    symlinkSync(join(linked.dir, 'build'), join(linked.dir, 'web/public'));
    const r = buildUi(linked.dir);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /web\/public is a link or a file/);
    assert.throws(() => readFileSync(join(linked.dir, 'web/dist/pages.json')));
  } finally {
    linked.remove();
  }
});

test('a build whose index.html has no single root fails', () => {
  const broken = appCopy('protostash-readable-broken');
  try {
    const file = join(broken.dir, 'web/index.html');
    const original = readFileSync(file, 'utf8');
    // Two empty roots, and a nonempty root before the empty one (the browser would mount into the first).
    for (const roots of ['<div id="root"></div><div id="root"></div>', '<main id="root"><p>x</p></main><div id="root"></div>',
      '<main id = "root"><p>x</p></main><div id="root"></div>', "<main id='root'></main><div id=\"root\"></div>", '<div data-id="root"></div>',
      '<div id="r&#111;ot"></div><div id="root"></div>', '<!-- <div id="root"></div> --><div id="r&#111;ot"></div>']) {
      writeFileSync(file, original.replace('<div id="root"></div>', roots));
      ok(buildUi(broken.dir), 'vite build');
      const r = prerender(broken.dir);
      assert.notEqual(r.status, 0, roots);
      assert.match(r.stderr, /no single empty <div id="root">|root isn't the one the browser mounts into/, roots);
    }
  } finally {
    broken.remove();
  }
});

const get = (base: string, path: string, headers: Record<string, string> = {}) => fetch(base + path, { headers, redirect: 'manual' });

test('every deployment: the signed-out page in HTML and Markdown with the registry’s name, noindex everywhere, robots that says no, no sitemap or llms.txt, the 404, serving order', { skip }, async () => {
  db!.psql("UPDATE orgs SET name = 'acme'");
  const app = await start(copy.dir, 'server/main.ts', db!.url, { REGISTRY_OWNER: 'acme' });
  try {
    const page = await get(app.base, '/');
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('vary'), 'Accept');
    assert.equal(page.headers.get('link'), '</?format=markdown>; rel="alternate"; type="text/markdown"');
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    const html = await page.text();
    assert.match(html, /<html lang="en" data-auth="out" data-registry="acme">/);
    assert.match(html, /<div id="root" data-prerendered data-page="signed-out">.*<h1>acme<\/h1>/s);
    assert.ok(html.includes(`<link rel="canonical" href="${app.base}/">`));
    assert.ok(html.includes(`<meta property="og:url" content="${app.base}/">`));
    assert.match(html, /<meta name="agent:documentation" content="\/agents.md">/);
    assert.doesNotMatch(html, /agent:instructions|llms\.txt/); // nothing points at a 404
    assert.ok(!html.includes(SLOT) && !html.includes('__PAGE_URL__'));
    assert.doesNotMatch(html, /og:image/); // APP-14: no AGENTCLOUD_APP_URL, so the request's own origin never names an image

    // ?format=markdown wins even over an explicit preference for HTML.
    for (const [path, headers] of [['/?format=markdown', {}], ['/?format=markdown', { accept: 'text/html, text/markdown;q=0' }], ['/', { accept: 'text/markdown' }], ['/', { accept: 'text/html;q=0.5, text/markdown' }], ['/', { accept: 'text/markdown, text/html' }]] as const) {
      const md = await get(app.base, path, headers);
      assert.equal(md.status, 200, `${path} ${JSON.stringify(headers)}`);
      assert.match(md.headers.get('content-type') ?? '', /^text\/markdown/, `${path} ${JSON.stringify(headers)}`);
      assert.match(await md.text(), /^\[protostash\]\(\/\)\n\n# acme\n/);
    }
    for (const accept of ['text/markdown;q=0', '*/*', 'text/html, text/markdown;q=0.5']) {
      assert.match((await get(app.base, '/', { accept })).headers.get('content-type') ?? '', /^text\/html/, accept);
    }

    // robots.txt lets crawlers in, so they read the noindex, and says no to search, AI input and training.
    for (const path of ['/robots.txt', '/ROBOTS.TXT', '/robots.txt/']) {
      const r = await get(app.base, path);
      assert.equal(r.status, 200, path);
      assert.equal(await r.text(), 'User-agent: *\nContent-Signal: search=no, ai-input=no, ai-train=no\nAllow: /\n', path);
    }
    // No sitemap or llms.txt, by any spelling, and never the static files of those names.
    for (const path of ['/sitemap.xml', '/llms.txt', '/LLMS.TXT', '/llms.txt/', '/%6clms.txt']) {
      const r = await get(app.base, path);
      assert.equal(r.status, 404, path);
      assert.doesNotMatch(await r.text(), /STATIC-/, path);
    }
    const guide = await get(app.base, '/agents.md');
    assert.equal(guide.status, 200);
    assert.equal(guide.headers.get('cache-control'), 'no-store');

    // A path that is no page's shape is a real 404 for anyone, with the prerendered page; a page's shape still goes to
    // sign-in signed out, so the status says nothing about which modules exist.
    for (const path of ['/nothing', '/a/b/c/d', '/acme', '/%74okens', '/%61cme/common', '/index.html', '/INDEX.HTML', '/build/pages.json', '/pages.json', '/.pages.json', '/build/.prerender/prerender.js', '/assets', '/example', '/example/', '/about.html', '/about.xhtml', '/.hidden.txt', '/%2ehidden.txt', '/linked.txt', '/web/dist/extra.txt']) {
      const r = await get(app.base, path);
      assert.equal(r.status, 404, path);
      assert.match(await r.text(), /data-page="not-found"/, path);
    }
    for (const path of ['/tokens', '/tokens/', '/acme/common', '/acme/common/commits/main', '/acme/common/commits/release%252Fqa', '/device', '/welcome', '/agents', '/build/common', '/oauth2/common']) {
      const r = await get(app.base, path);
      assert.equal(r.status, 302, path);
      assert.match(r.headers.get('location') ?? '', /^\/auth\/sign-in\?return_to=/, path);
    }
    // Every asset the served pages reference loads.
    for (const doc of [html, await (await get(app.base, '/nothing')).text()]) {
      const refs = [...doc.matchAll(/(?:src|href)="(\/[^"]+)"/g)].map((m) => m[1]!).filter((r) => r.startsWith('/assets/') || r === '/icon.svg');
      assert.ok(refs.length >= 3, refs.join());
      for (const ref of refs) {
        const r = await get(app.base, ref);
        assert.equal(r.status, 200, ref);
        // A browser refuses a stylesheet or script served as anything else.
        const type = ref.endsWith('.css') ? /^text\/css\b/ : ref.endsWith('.js') ? /^(text|application)\/javascript\b/ : ref.endsWith('.svg') ? /^image\/svg\+xml\b/ : /./;
        assert.match(r.headers.get('content-type') ?? '', type, ref);
      }
    }
    // Static files: only eligible regular files, GET and HEAD.
    assert.equal(await (await get(app.base, '/extra.txt')).text(), 'EXTRA');
    assert.equal((await fetch(`${app.base}/extra.txt`, { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(`${app.base}/extra.txt`, { method: 'OPTIONS' })).status, 404);
    assert.equal((await get(app.base, '/icon.svg')).status, 200);
    assert.equal((await get(app.base, '/gen/x.txt')).status, 404); // /gen is the package feeds', never a file
    assert.equal((await get(app.base, '/admin')).status, 404);
    for (const path of ['/?format=markdown', '/nothing', '/tokens', '/icon.svg', '/auth/sign-in', '/robots.txt', '/agents.md', '/api/health']) {
      assert.equal((await get(app.base, path)).headers.get('x-robots-tag'), 'noindex, nofollow', path);
    }

    // A member gets the registry's SPA, never the prerendered page or Markdown; an outsider gets the no-access page.
    const member = await get(app.base, '/', { cookie: session(db!, 'member'), accept: 'text/markdown' });
    const memberHtml = await member.text();
    assert.equal(member.status, 200);
    assert.match(memberHtml, /data-auth="in"/);
    assert.doesNotMatch(memberHtml, /data-prerendered|acme/);
    assert.equal(member.headers.get('vary'), null);
    const memberMissing = await get(app.base, '/nothing', { cookie: session(db!, 'member') });
    assert.equal(memberMissing.status, 404);
    // An owner may be named "build" (tokens.ts OWNER): its module pages are pages, as on origin/main.
    const ownerNamedBuild = await get(app.base, '/build/common', { cookie: session(db!, 'member') });
    assert.equal(ownerNamedBuild.status, 200);
    assert.match(await ownerNamedBuild.text(), /data-auth="in"/);
    assert.equal((await get(app.base, '/', { cookie: session(db!, null) })).status, 403);
  } finally {
    await app.stop();
  }
});

test('canonical URLs come from AGENTCLOUD_APP_URL', { skip }, async () => {
  const app = await start(copy.dir, 'server/main.ts', db!.url, { AGENTCLOUD_APP_URL: 'https://protostash.example.test' });
  try {
    const html = await (await get(app.base, '/')).text();
    assert.ok(html.includes('<link rel="canonical" href="https://protostash.example.test/">'));
    assert.ok(html.includes('<meta property="og:url" content="https://protostash.example.test/">'));
  } finally {
    await app.stop();
  }
});

for (const [name, env, headers] of [
  ['Preview (AGC_PREVIEW_EXPIRES_AT)', { AGC_PREVIEW_EXPIRES_AT: '2099-01-01T00:00:00Z' }, {}],
  ['Preview (X-Agc-Preview: private)', {}, { 'x-agc-preview': 'private' }],
  ['Edge (AGC_AUTH_PROVIDER=edge)', { AGC_AUTH_PROVIDER: 'edge' }, {}],
] as const) {
  test(`${name}: the same robots, no sitemap or llms, and / is the SPA with no Markdown; the guide stays`, { skip }, async () => {
    const app = await start(copy.dir, 'server/main.ts', db!.url, env);
    try {
      // robots.txt is Off's here too: crawlers get in and read the noindex.
      const robots = await get(app.base, '/robots.txt', headers);
      assert.equal(robots.status, 200);
      assert.equal(await robots.text(), 'User-agent: *\nContent-Signal: search=no, ai-input=no, ai-train=no\nAllow: /\n');
      for (const path of ['/sitemap.xml', '/llms.txt']) assert.equal((await get(app.base, path, headers)).status, 404, path);
      assert.equal((await get(app.base, '/', headers)).headers.get('x-robots-tag'), 'noindex, nofollow');
      const page = await get(app.base, '/?format=markdown', { ...headers, accept: 'text/markdown' });
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type') ?? '', /^text\/html/);
      assert.equal(page.headers.get('link'), null);
      const html = await page.text();
      assert.match(html, /data-auth="out"/);
      assert.doesNotMatch(html, /data-prerendered/);
      assert.equal((await get(app.base, '/agents.md', headers)).status, 200);
    } finally {
      await app.stop();
    }
  });
}

test('REGISTRY_SUSPENDED=all: / is still the prerendered page, robots.txt still says no to everything, the rest is refused', { skip }, async () => {
  const app = await start(copy.dir, 'server/main.ts', db!.url, { REGISTRY_SUSPENDED: 'all' });
  try {
    const page = await get(app.base, '/');
    assert.equal(page.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /data-prerendered data-page="signed-out"/);
    assert.doesNotMatch(html, /agent:instructions/);
    const robots = await get(app.base, '/robots.txt');
    assert.equal(robots.status, 200);
    assert.equal(await robots.text(), 'User-agent: *\nContent-Signal: search=no, ai-input=no, ai-train=no\nAllow: /\n');
    for (const path of ['/sitemap.xml', '/llms.txt', '/nothing', '/tokens']) assert.equal((await get(app.base, path)).status, 423, path);
    assert.equal((await get(app.base, '/icon.svg')).status, 200);
    assert.equal((await get(app.base, '/agents.md')).headers.get('cache-control'), 'no-store');
  } finally {
    await app.stop();
  }
});

// Unit checks of what the bundle's text becomes, with a hostile name and an odd host, through a bare Hono app.
test('the registry’s name and the canonical URL are escaped for where they go', async () => {
  const { Hono } = await import('hono');
  const { createReadable } = await import('./readable.ts');
  const { renderPageHtml } = await import('./registry/pages.ts');
  const { pool } = await import('./db.ts');
  after(() => pool.end());
  const saved = process.env.AGENTCLOUD_APP_URL;
  delete process.env.AGENTCLOUD_APP_URL;
  after(() => { if (saved !== undefined) process.env.AGENTCLOUD_APP_URL = saved; });
  const readable = createReadable(bundle(), dist);
  const name = '<a $& "b">_*';
  const app = new Hono();
  app.get('/', (c) => readable.signedOut(c, name, (h) => renderPageHtml(h, false, name)));
  const html = await (await app.request('/')).text();
  assert.ok(html.includes('<h1>&lt;a $&amp; &quot;b&quot;&gt;_*</h1>'));
  assert.ok(html.includes('data-registry="&#60;a $&#38; &#34;b&#34;&#62;_*"'));
  const md = await (await app.request('/?format=markdown')).text();
  assert.ok(md.includes('# \\<a $& "b"\\>\\_\\*\n'));
  // A host holding a quote and an ampersand (Node's URL parser keeps both): escaped in the attribute.
  const odd = 'http://a"b&c.test';
  const oddHtml = await (await app.request(`${odd}/`)).text();
  assert.ok(oddHtml.includes('<link rel="canonical" href="http://a&quot;b&amp;c.test/">'), oddHtml.match(/<link rel="canonical"[^>]*>/)?.[0]);
});

test('the production server stops at start without build/pages.json, rather than serve without it', { skip }, async () => {
  const bundleFile = join(copy.dir, 'build/pages.json');
  renameSync(bundleFile, `${bundleFile}.aside`);
  try {
    const r = spawnSync(process.execPath, ['server/main.ts'], { cwd: copy.dir, encoding: 'utf8', timeout: 20_000,
      env: { ...process.env, PORT: '0', DATABASE_URL: db!.url, AGENTCLOUD_MIRROR: '1', AGC_AUTH_URL: 'http://127.0.0.1:9', AGC_AUTH_TOKEN: 'x', REGISTRY_SUSPENDED: '' } });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /ENOENT[^\n]*build\/pages\.json/);
    assert.doesNotMatch(r.stdout + r.stderr, /listening/);
  } finally {
    renameSync(`${bundleFile}.aside`, bundleFile);
  }
});

// APP-14: the preview image's tags come only from the platform's own address, from a probe that runs in the background,
// so a page never waits on it (the route's one-second budget, AGENTS.md).
test('the preview image: never waited on, only from AGENTCLOUD_APP_URL, and only a PNG', async (t) => {
  const { previewTags } = await import('./readable.ts');
  const calls: string[] = [];
  let answer: () => Promise<Response> = async () => new Response(null, { headers: { 'content-type': 'image/png' } });
  t.mock.method(globalThis, 'fetch', (url: URL, init: RequestInit) => {
    assert.equal(init.method, 'HEAD');
    assert.equal(init.redirect, 'manual');
    calls.push(url.href);
    return answer();
  });
  const settle = () => new Promise((r) => setTimeout(r, 10));

  assert.equal(previewTags(undefined)(), '');
  assert.equal(previewTags('not a url')(), '');
  assert.deepEqual(calls, []); // no address, no probe: the request's own origin never names an image

  const tags = previewTags('https://user:pass@brand.example.test/some/path');
  assert.equal(tags(), ''); // the first page doesn't wait for the probe
  await settle();
  assert.deepEqual(calls, ['https://brand.example.test/.agc/brand/preview.png']);
  assert.match(tags(), /^<meta property="og:image" content="https:\/\/brand\.example\.test\/\.agc\/brand\/preview\.png"><meta name="twitter:image" [^>]+><meta name="twitter:card" content="summary_large_image">$/);
  assert.equal(calls.length, 1); // cached for 30 s, so the second page sent no probe

  // A slow probe never delays a page; a miss (not a PNG) gives no tags.
  answer = () => new Promise((r) => setTimeout(() => r(new Response(null, { status: 404 })), 300));
  const slow = previewTags('https://no-brand.example.test');
  const started = Date.now();
  assert.equal(slow(), '');
  assert.ok(Date.now() - started < 50);
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(slow(), '');
});
