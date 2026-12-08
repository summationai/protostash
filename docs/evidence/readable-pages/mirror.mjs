// The mirror's signed-out page in a browser: it must show the registry's name as its heading, the Sign in link and the
// guide link, with no failed request, page error or console error. Usage: node mirror.mjs <base> <registry name>.
// Exits 1 otherwise.
import { chromium } from 'playwright';
const [base, name] = process.argv.slice(2);
if (!name) throw new Error('usage: node mirror.mjs <base> <registry name>');
const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP protostash.test 127.0.0.1'] });
const page = await browser.newPage();
const bad = [];
page.on('response', (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url()}`); });
page.on('requestfailed', (r) => bad.push(`requestfailed ${r.url()}`));
page.on('pageerror', (e) => bad.push(`pageerror ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error') bad.push(`console.error ${m.text().slice(0, 200)}`); });
await page.goto(base + '/', { waitUntil: 'networkidle' });
const h1 = await page.locator('#root h1').count() ? await page.locator('#root h1').textContent() : null;
const signIn = await page.locator('#root a[href="/auth/sign-in?return_to=/"]', { hasText: 'Sign in' }).count();
const guide = await page.locator('#root a[href="/agents.md"]').count();
await browser.close();
const ok = h1 === name && signIn === 1 && guide === 1 && bad.length === 0;
console.log(JSON.stringify({ ok, h1, signIn, guide, bad }));
process.exit(ok ? 0 : 1);
