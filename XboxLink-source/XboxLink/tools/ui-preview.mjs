// Runs the real renderer in a normal browser against a fake Xbox world (tools/preview/stub.js).
//   node tools/ui-preview.mjs           -> serve it and print the URL (open in any browser)
//   node tools/ui-preview.mjs --shots   -> also take screenshots into tools/shots (needs Playwright)
// Scenarios: ?s=dash | signin | signin-code | empty | error | fail-connect   Options: &slow &pad
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { startPreviewServer } from './preview/server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { server, base } = await startPreviewServer(Number(process.env.PORT || 0));

if (!process.argv.includes('--shots')) {
  console.log(`XboxLink UI preview (fake console, no Xbox needed): ${base}`);
  console.log('Scenarios: ?s=dash | signin | signin-code | empty | error | fail-connect   Options: &slow &pad');
} else {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright');
  const outDir = path.join(here, 'shots');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
  const problems = [];

  async function open(query, size = { width: 1280, height: 800 }) {
    const page = await browser.newPage({ viewport: size });
    page.on('pageerror', (e) => problems.push(`${query}: pageerror ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`${query}: console.error ${m.text()}`); });
    await page.goto(`${base}${query}`);
    return page;
  }
  const shot = async (page, name) => { await page.waitForTimeout(700); await page.screenshot({ path: path.join(outDir, `${name}.png`) }); console.log('shot', name); };

  let page = await open('?s=signin'); await page.waitForSelector('[data-action="sign-in"]'); await shot(page, '01-signin');
  await page.click('[data-action="sign-in"]'); await page.waitForSelector('.device-code'); await shot(page, '02-signin-code'); await page.close();

  page = await open('?s=dash&pad'); await page.waitForSelector('.hero h1'); await page.waitForSelector('[data-action="connect"]'); await shot(page, '03-dashboard');
  await page.click('.console-row[data-id="F4000BBBB2222"]'); await shot(page, '04-dashboard-console-off');
  await page.click('[data-action="open-settings"]'); await page.waitForSelector('.drawer.open'); await shot(page, '05-settings'); await page.close();

  page = await open('?s=empty'); await page.waitForSelector('.help'); await shot(page, '06-no-console'); await page.close();
  page = await open('?s=error'); await page.waitForSelector('.inline-error'); await shot(page, '07-load-error'); await page.close();

  page = await open('?s=dash&slow&pad'); await page.waitForSelector('[data-action="connect"]'); await page.click('[data-action="connect"]');
  await page.waitForSelector('.steps li[data-state="active"]'); await page.waitForTimeout(1800); await shot(page, '08-connecting');
  await page.waitForSelector('.stream-ui', { timeout: 30000 });
  await page.waitForFunction(() => { const el = document.querySelector('#hud-fps'); return el && el.textContent !== '\u2014' && document.querySelector('#hud-rate').textContent !== '\u2014'; }, null, { timeout: 15000 });
  await page.mouse.move(400, 400); await shot(page, '09-stream');
  await page.keyboard.press('KeyH'); await page.waitForTimeout(500); await shot(page, '10-stream-controls-hidden');
  await page.keyboard.press('KeyH'); await page.mouse.move(500, 420);
  const hud = await page.evaluate(() => ({ q: document.querySelector('#hud-q').textContent, ping: document.querySelector('#hud-ping').textContent, fps: document.querySelector('#hud-fps').textContent, rate: document.querySelector('#hud-rate').textContent, res: document.querySelector('#hud-res').textContent, dec: document.querySelector('#hud-dec').textContent, path: document.querySelector('#hud-path').textContent }));
  console.log('HUD readout:', JSON.stringify(hud));
  await page.click('[data-action="disconnect"]'); await page.waitForSelector('.dash'); await shot(page, '11-after-disconnect'); await page.close();

  page = await open('?s=fail-connect'); await page.waitForSelector('[data-action="connect"]'); await page.click('[data-action="connect"]');
  await page.waitForSelector('.panel h1'); await shot(page, '12-connect-failed'); await page.close();

  page = await open('?s=dash&pad', { width: 1000, height: 680 }); await page.waitForSelector('[data-action="connect"]'); await shot(page, '13-dashboard-small'); await page.close();

  await browser.close();
  server.close();
  console.log(problems.length ? `\nPROBLEMS:\n${problems.join('\n')}` : '\nNo page errors or console errors in any scenario.');
  process.exit(problems.length ? 1 : 0);
}
