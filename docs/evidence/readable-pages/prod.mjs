import { chromium } from 'playwright';
const out = process.argv[2];
const browser = await chromium.launch();
for (const width of [1280, 390]) {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.goto('https://protostash.agent.cloud/', { waitUntil: 'networkidle' });
  await page.screenshot({ path: `${out}/production-home-${width}.png`, fullPage: true });
  console.log(width, await page.locator('h1').first().textContent());
  await page.close();
}
await browser.close();
