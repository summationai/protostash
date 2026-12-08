// Hydration and screenshots for readable pages. Usage: node hydrate.mjs <base http://protostash.test:PORT> <outdir> <label> [cookie]
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
const [base, out, label, cookie] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const port = new URL(base).port;
const browser = await chromium.launch({ args: [`--host-resolver-rules=MAP protostash.test 127.0.0.1`] });
const report = [];
let failed = false;
for (const [path, status] of [['/', 200], ['/nothing', 404]]) {
  for (const width of [1280, 390]) {
    const ctx = await browser.newContext({ viewport: { width, height: 800 } });
    const page = await ctx.newPage();
    const problems = [];
    page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !m.text().startsWith('Failed to load resource')) problems.push(`console.${m.type()}: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
    page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()}`));
    page.on('response', (r) => { if (r.status() >= 400 && r.url() !== base + path) problems.push(`HTTP ${r.status()}: ${r.url()}`); });
    // Hold the client bundle until the server's <h1> is in hand.
    let release; const held = new Promise((r) => { release = r; });
    await page.route('**/assets/*.js', async (route) => { await held; await route.continue(); });
    const res = await page.goto(base + path, { waitUntil: 'commit' });
    await page.waitForSelector('#root h1', { state: 'attached' });
    const before = await page.evaluate(() => { const h = document.querySelector('#root h1'); window.__serverH1 = h; return { text: h.textContent, prerendered: document.getElementById('root').hasAttribute('data-prerendered'), react: Object.keys(h).some((k) => k.startsWith('__reactFiber')) }; });
    release();
    // React has committed on this very node: its fiber key, which only hydration or a render sets.
    const hydrated = await page.waitForFunction(() => Object.keys(window.__serverH1).some((k) => k.startsWith('__reactFiber')), null, { timeout: 10_000 }).then(() => true, () => false);
    if (!hydrated) problems.push('the server-rendered <h1> was never hydrated (React never committed on it)');
    // Two frames after React's commit, so a recoverable error's client re-render would have replaced the node by now.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    await page.waitForLoadState('networkidle');
    const after = await page.evaluate(() => ({ same: window.__serverH1 === document.querySelector('#root h1') && window.__serverH1.isConnected, text: document.querySelector('#root h1').textContent, title: document.title }));
    const file = `${out}/${label}${path === '/' ? '-home' : '-404'}-${width}.png`;
    await page.screenshot({ path: file, fullPage: true });
    const ok = hydrated && res.status() === status && after.title === (path === '/' ? 'protostash' : 'Page not found · protostash') && before.prerendered && !before.react && after.same && problems.length === 0;
    if (!ok) failed = true;
    report.push({ path, width, status: res.status(), before, after, problems, screenshot: file.split("/").at(-1), ok });
    await ctx.close();
  }
}
if (cookie) {
  // A member's / is the registry's SPA, held to the same checks: every response, request and console error counts.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await ctx.addCookies([{ name: cookie.split('=')[0], value: cookie.split('=').slice(1).join('='), domain: 'protostash.test', path: '/' }]);
  const page = await ctx.newPage();
  const problems = [];
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type()) && !m.text().startsWith('Failed to load resource')) problems.push(`console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('requestfailed', (r) => problems.push(`requestfailed: ${r.url()}`));
  page.on('response', (r) => { if (r.status() >= 400) problems.push(`HTTP ${r.status()}: ${r.url()}`); });
  const res = await page.goto(base + '/', { waitUntil: 'networkidle' });
  const nav = await page.locator('nav.topnav').count();
  const prerendered = await page.evaluate(() => document.getElementById('root').hasAttribute('data-prerendered'));
  await page.screenshot({ path: `${out}/${label}-member-home-1280.png`, fullPage: true });
  const ok = res.status() === 200 && nav === 1 && !prerendered && problems.length === 0;
  report.push({ path: '/ (member)', status: res.status(), nav, prerendered, problems, ok });
  if (!ok) failed = true;
  await ctx.close();
}
await browser.close();
writeFileSync(`${out}/${label}-hydration.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report.map(({ path, width, status, ok, problems, before, after }) => ({ path, width, status, ok, problems, before, after }))));
process.exit(failed ? 1 : 0);
