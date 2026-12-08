// The mirror's dev server (server/dev.ts, what agc up runs), started for real in a copy of the app that also holds a local
// build (web/dist, build/pages.json) and files in web/public that collide with pages and discovery names. A mirror serves
// the SPA (its robots.txt is app.ts's; no sitemap or llms.txt), but must answer the same statuses as production, in every REGISTRY_SUSPENDED mode,
// and never serve the build. Plus Vite itself: the project config's deny list, with a positive control. Needs a local
// Postgres; skipped without one.
import assert from 'node:assert/strict';
import { createServer as http } from 'node:http';
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { appCopy, buildUi, database, ok, prerender, session, start } from './test/built.ts';

const db = database('bsr_dev_mirror');
const skip = !db && 'no local Postgres (createdb failed)';
const copy = appCopy('protostash-mirror');
after(copy.remove);
const BUNDLE = 'PROTOSTASHREGISTRYNAMESLOT';
if (db) {
  ok(buildUi(copy.dir), 'vite build');
  ok(prerender(copy.dir), 'prerender');
  for (const [name, body] of Object.entries({ tokens: 'PUBLIC-TOKENS', 'acme/common': 'PUBLIC-MODULE', 'robots.txt': 'PUBLIC-ROBOTS', 'llms.txt': 'PUBLIC-LLMS', 'extra.txt': 'PUBLIC-EXTRA',
    // Public files at the paths of the SPA's own modules: under "all" these must not pass as Vite's modules.
    'src/collide.txt': 'PUBLIC-SRC', '@id/collide.txt': 'PUBLIC-ID' })) {
    mkdirSync(join(copy.dir, 'web/public', name, '..'), { recursive: true });
    writeFileSync(join(copy.dir, 'web/public', name), body);
  }
  // Links in web/public to the bundle and to a file anywhere: Vite's public-file handler skips the deny list.
  symlinkSync(join(copy.dir, 'build/pages.json'), join(copy.dir, 'web/public/pages-link.json'));
  symlinkSync(join(copy.dir, 'build'), join(copy.dir, 'web/public/build-link'));
  // A link whose name holds a literal %2F: Vite's handlers keep it in the name, so /a%2Fpages-link.json opens this file.
  mkdirSync(join(copy.dir, 'web/public/a%2Fpages-link.json', '..'), { recursive: true });
  symlinkSync(join(copy.dir, 'build/pages.json'), join(copy.dir, 'web/public/a%2Fpages-link.json'));
  // web/src: a regular file named `x/y.ts` and a link named `x%2Fy.ts` to the bundle. For /src/x%2Fy.ts the two decoders
  // name different files; neither is served.
  mkdirSync(join(copy.dir, 'web/src/x'), { recursive: true });
  writeFileSync(join(copy.dir, 'web/src/x/y.ts'), 'export const y = 1;\n');
  symlinkSync(join(copy.dir, 'build/pages.json'), join(copy.dir, 'web/src/x%2Fy.ts'));
  // Regular folders holding a linked extensionless index, in web/public and in web/: Vite can pick one for /dir or /dir/.
  for (const dir of ['web/public/pdir', 'web/wdir']) {
    mkdirSync(join(copy.dir, dir), { recursive: true });
    symlinkSync(join(copy.dir, 'build/pages.json'), join(copy.dir, dir, 'index'));
  }
}

const get = (base: string, path: string) => fetch(base + path, { redirect: 'manual' });
const LEAKS = /PUBLIC-(TOKENS|MODULE|ROBOTS|LLMS)|PROTOSTASHREGISTRYNAMESLOT|"discovery"|"signedOut"/;

for (const mode of ['', 'read', 'all'] as const) {
  test(`a mirror under REGISTRY_SUSPENDED="${mode}": pages before files, no discovery, no build, the 404`, { skip }, async () => {
    const app = await start(copy.dir, 'server/dev.ts', db!.url, { REGISTRY_SUSPENDED: mode });
    const refused = mode === 'all' ? 423 : null;
    try {
      // A page's path is the gate's, never a file in web/public, in any spelling Vite would decode: an encoded spelling is
      // no page (production's 404), and never the file.
      // A malformed escape in a label is still a module page's shape: sign-in, as in production.
      for (const [path, status] of [['/tokens', 302], ['/acme/common', 302], ['/build/common', 302], ['/acme/common/commits/%E0%A4%A', 302], ['/wdir/index', 302], ['/pdir/index', 302], ['/public/pdir/', 302], ['/%74okens', 404], ['/acme/%63ommon', 404], ['/%61cme/common', 404]] as const) {
        const r = await get(app.base, path);
        assert.equal(r.status, refused ?? status, path);
        assert.doesNotMatch(await r.text(), LEAKS, path);
      }
      // robots.txt is Off's, as everywhere (open under "all", as in production), and says noindex like everything else.
      const robots = await get(app.base, '/robots.txt');
      assert.equal(robots.status, 200);
      assert.equal(await robots.text(), 'User-agent: *\nContent-Signal: search=no, ai-input=no, ai-train=no\nAllow: /\n');
      // No sitemap or llms.txt on a mirror, and never the build's files, by any spelling, links and /@fs/ aliases included.
      const fs = `/@fs${copy.dir}`;
      for (const path of ['/ROBOTS.TXT', '/llms.txt', '/sitemap.xml', '/public/robots.txt', '/public/LLMS.TXT', '/build/pages.json', '/build/%70ages.json', '/BUILD/pages.json',
        `${fs}/build/pages.json`, '/dist/index.html', '/missing%', '/src/x%2Fy.ts', '/a%2Fpages-link.json', '/missing%2Fpages-link.json', '/pdir', '/pdir/', '/wdir', '/wdir/', '/pages-link.json', '/%70ages-link.json', '/build-link/pages.json', '/public/pages-link.json', '/public/build-link/pages.json', `${fs}/web/public/pages-link.json`, `${fs}/web/public/build-link/pages.json`, `${fs}/web/dist/index.html`, '/no-such/page/here/at-all', '/nothing']) {
        const r = await get(app.base, path);
        const expected = refused ?? 404;
        assert.equal(r.status, expected, path);
        const body = await r.text();
        assert.doesNotMatch(body, LEAKS, path);
        if (expected === 404) assert.match(body, /data-page="not-found"/, path);
      }
      assert.equal((await get(app.base, '/agents.md')).status, 200);
      // Every response says noindex: the page, a redirect, the 404, a Vite file, the guide.
      for (const path of ['/', '/tokens', '/nothing', '/icon.svg', '/@vite/client', '/agents.md', '/robots.txt']) {
        assert.equal((await get(app.base, path)).headers.get('x-robots-tag'), 'noindex, nofollow', path);
      }
      // A member's module pages, owners named after server prefixes included, are the SPA, as in production. (Under "read",
      // /mcp/* is the switch's, in production too.)
      if (mode === '') {
        const cookie = session(db!, 'member');
        for (const path of ['/acme/common', '/build/common', '/auth/common', '/mcp/common', '/oauth/common', '/acme/common/commits/%E0%A4%A']) {
          const r = await fetch(app.base + path, { headers: { cookie }, redirect: 'manual' });
          assert.equal(r.status, 200, path);
          assert.match(await r.text(), /data-auth="in"/, path);
        }
      }
      const home = await get(app.base, '/');
      assert.equal(home.status, 200);
      const homeHtml = await home.text();
      assert.match(homeHtml, /data-auth="out"/);
      // The page's own module scripts, as served: the app's entry among them (the import graph below starts from these).
      const scripts = [...homeHtml.matchAll(/<script\b[^>]*type="module"[^>]*\ssrc="(\/[^"]+)"/g)].map((m) => m[1]!);
      assert.ok(scripts.includes('/src/main.tsx'), scripts.join());
      // An ordinary public file comes from Vite, except where production refuses it (suspend.ts): there, 423 first.
      const extra = await get(app.base, '/extra.txt');
      assert.equal(extra.status, refused ?? 200);
      if (!refused) assert.equal(await extra.text(), 'PUBLIC-EXTRA');
      // What the signed-out page loads still loads, under every mode: the icon, Vite's client and the app's entry.
      const modules = realpathSync(join(copy.dir, 'node_modules'));
      for (const path of ['/icon.svg', '/@vite/client', '/src/main.tsx', `/@fs${modules}/vite/dist/client/env.mjs`]) assert.equal((await get(app.base, path)).status, 200, path);
      // And every module the entry loads, followed through the whole import graph as the browser would (the app's own
      // modules, React's optimized dependencies, Vite's client and the CSS), each 200.
      const seen = new Set<string>();
      // Plus what the page's inline module scripts import (Vite's React Refresh bootstrap imports /@react-refresh).
      const inline = [...homeHtml.matchAll(/(?:\bfrom|\bimport)\s*["'](\/[^"']+)["']/g)].map((m) => m[1]!);
      assert.ok(inline.includes('/@react-refresh'), inline.join());
      const queue = [...scripts, ...inline];
      while (queue.length) {
        const path = queue.shift()!;
        if (seen.has(path)) continue;
        seen.add(path);
        const r = await get(app.base, path);
        assert.equal(r.status, 200, path);
        for (const m of (await r.text()).matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["'](\/[^"']+)["']/g)) queue.push(m[1]!);
      }
      const loaded = [...seen];
      assert.ok(loaded.some((p) => p.startsWith('/src/api.ts')) && loaded.filter((p) => p.includes('/.vite/deps/')).length >= 2 && loaded.some((p) => p.startsWith('/src/styles.css')), loaded.join('\n'));
      // Any other file through /@fs/ is the switch's under "all", and so is a public file at a module's path.
      for (const [path, body] of [[`/@fs${copy.dir}/agentcloud.toml`, null], ['/src/collide.txt', 'PUBLIC-SRC'], ['/@id/collide.txt', null]] as const) {
        const r = await get(app.base, path);
        if (refused) assert.equal(r.status, 423, path);
        else if (body) assert.equal(await r.text(), body, path); // a mirror that isn't suspended serves its public files (Vite's /@id/ never does)
      }
    } finally {
      await app.stop();
    }
  });
}

// Vite alone, with the project's config (no dev.ts in front): its deny list refuses the build through /@fs/. The same
// request with the rule taken out is served, so the rule is what refuses it.
test('Vite with the project config denies /@fs/ into build/ and web/dist; without the rule it would serve them', { skip }, async () => {
  const { createServer } = await import('vite');
  const { APP_DENY, VITE_DEFAULT_DENY } = await import('../vite.config.ts');
  // deny null: the project's config file. A list: no config file (Vite merges arrays, so an override can't drop a rule),
  // just that deny list.
  async function fetchThrough(deny: string[] | null, path: string) {
    const server = http();
    const ui = await createServer({ configFile: deny ? false : join(copy.dir, 'vite.config.ts'), root: join(copy.dir, 'web'), appType: 'custom', logLevel: 'silent',
      server: { middlewareMode: true, hmr: false, ...(deny ? { fs: { deny } } : {}) } });
    server.on('request', (req, res) => ui.middlewares(req, res, () => { res.statusCode = 404; res.end('fallthrough'); }));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const { port } = server.address() as { port: number };
      const r = await fetch(`http://127.0.0.1:${port}${path}`);
      return { status: r.status, body: await r.text() };
    } finally {
      server.close();
      await ui.close();
    }
  }
  for (const file of ['build/pages.json', 'web/dist/index.html']) {
    const path = `/@fs${copy.dir}/${file}`;
    const denied = await fetchThrough(null, path);
    assert.equal(denied.status, 403, file);
    assert.doesNotMatch(denied.body, new RegExp(BUNDLE));
    const control = await fetchThrough(VITE_DEFAULT_DENY, path);
    assert.equal(control.status, 200, `${file}: served without the app's rules`);
  }
  // Anchored to the checkout's own real path (this process imports the repo's config), never a bare **/build/**.
  // (Its behaviour is the mirror test at …/build/protostash below; here, its shape, whatever characters the path holds.)
  assert.ok(APP_DENY.every((rule) => rule.startsWith('/') && !rule.startsWith('**')), APP_DENY.join());
  assert.ok(APP_DENY.some((rule) => rule.endsWith('/build/**')) && APP_DENY.some((rule) => rule.endsWith('/web/dist/**')), APP_DENY.join());
  // Vite's public-file handler skips the deny list: a link in web/public to the bundle is served by Vite alone. So the
  // mirror's own refusal (dev.ts publicLink, asserted above) is what keeps it out.
  for (const path of ['/pages-link.json', '/a%2Fpages-link.json', '/pdir/', '/src/x%2Fy.ts']) {
    const linked = await fetchThrough(null, path);
    assert.equal(linked.status, 200, path);
    assert.match(linked.body, /"signedOut"/, path);
  }
});

test('vite.config.ts keeps every one of Vite’s own default deny rules', async () => {
  const { resolveConfig } = await import('vite');
  const { VITE_DEFAULT_DENY } = await import('../vite.config.ts');
  const defaults = await resolveConfig({ configFile: false, root: 'web', logLevel: 'silent' }, 'serve');
  assert.deepEqual([...defaults.server.fs.deny].sort(), [...VITE_DEFAULT_DENY].sort());
});

// web/public itself a link to build/ (a local build left pages.json there): a mirror serves none of it.
test('a mirror whose web/public is a link serves nothing through it', { skip }, async () => {
  const linked = appCopy('protostash-mirror-rootlink');
  try {
    ok(buildUi(linked.dir), 'vite build');
    ok(prerender(linked.dir), 'prerender');
    rmSync(join(linked.dir, 'web/public'), { recursive: true });
    symlinkSync(join(linked.dir, 'build'), join(linked.dir, 'web/public'));
    const app = await start(linked.dir, 'server/dev.ts', db!.url);
    try {
      for (const path of ['/pages.json', '/public/pages.json', '/%70ages.json']) {
        const r = await get(app.base, path);
        assert.equal(r.status, 404, path);
        assert.doesNotMatch(await r.text(), LEAKS, path);
      }
    } finally {
      await app.stop();
    }
  } finally {
    linked.remove();
  }
});

// A checkout that sits under a folder named build: its source still loads, and its own build/ is still refused.
test('a mirror checked out under a folder named build serves its source and still refuses its build', { skip }, async () => {
  const nested = appCopy('protostash-mirror-under', 'build/protostash');
  try {
    ok(buildUi(nested.dir), 'vite build');
    ok(prerender(nested.dir), 'prerender');
    const app = await start(nested.dir, 'server/dev.ts', db!.url);
    try {
      assert.equal((await get(app.base, '/src/main.tsx')).status, 200);
      assert.equal((await get(app.base, '/@vite/client')).status, 200);
      for (const path of [`/@fs${nested.dir}/build/pages.json`, '/build/pages.json']) {
        const r = await get(app.base, path);
        assert.equal(r.status, 404, path);
        assert.doesNotMatch(await r.text(), LEAKS, path);
      }
    } finally {
      await app.stop();
    }
  } finally {
    nested.remove();
  }
});
