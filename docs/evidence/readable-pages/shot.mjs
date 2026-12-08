import { chromium } from 'playwright';
const [base, out, label] = process.argv.slice(2);
const browser = await chromium.launch({ args: ['--host-resolver-rules=MAP protostash.test 127.0.0.1'] });
for (const width of [1280, 390]) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.goto(base + '/', { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${out}/${label}-home-${width}.png`, fullPage: true });
  await page.close();
}
await browser.close();
