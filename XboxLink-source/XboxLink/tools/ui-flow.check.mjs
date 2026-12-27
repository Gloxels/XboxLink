// Drives the real renderer (app.js + stream/*) in Chromium against the fake Xbox world:
// sign-in, console list, connect, keyboard -> controller packets arriving at the "console",
// settings, hide controls, reconnect after the console drops, disconnect.
// Needs Playwright (npm i --no-save playwright). It tests XboxLink's own logic, not a real console.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startPreviewServer } from './preview/server.mjs';
import { decodeGamepadPacket } from '../src/renderer/stream/packet.js';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('Playwright is not installed: npm i --no-save playwright && npx playwright install chromium'); process.exit(2); }

const { server, base } = await startPreviewServer();
const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
const problems = [];
let failures = 0;

async function open(query) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => problems.push(`${query}: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${query}: console.error ${m.text()}`); });
  await page.goto(`${base}${query}`);
  return page;
}
async function check(name, fn) {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures++; console.log(`FAIL ${name}\n     ${String(e.message).split('\n').join('\n     ')}`); }
}
const text = (page, sel) => page.$eval(sel, (el) => el.textContent.trim());

// 1. sign-in -> dashboard
let page = await open('?s=signin');
await check('first launch shows the sign-in screen; the device code appears; finishing sign-in lands on the dashboard', async () => {
  await page.waitForSelector('[data-action="sign-in"]');
  await page.click('[data-action="sign-in"]');
  await page.waitForSelector('.device-code');
  assert.equal(await text(page, '.device-code'), 'K7QM4XPD');
  await page.waitForSelector('.dash', { timeout: 10000 });
  await page.waitForFunction(() => { const h = document.querySelector('.hero h1'); return h && h.textContent === 'Living Room'; });
  assert.match(await text(page, '.topbar .chip'), /Alex Rivera/);
});
await page.close();

// 2. cancelling the sign-in returns to the start
page = await open('?s=signin-code');
await check('cancel during sign-in returns to the sign-in screen without an error', async () => {
  await page.click('[data-action="sign-in"]');
  await page.waitForSelector('.device-code');
  await page.click('[data-action="cancel-signin"]');
  await page.waitForSelector('[data-action="sign-in"]');
  assert.equal(await page.$('.inline-error'), null);
});
await page.close();

// 3. dashboard behaviour
page = await open('?s=dash&pad');
await page.waitForSelector('[data-action="connect"]');
await check('console cards: selecting a console that is off disables Connect and explains why', async () => {
  await page.click('.console-row[data-id="F4000BBBB2222"]');
  assert.equal(await page.$eval('[data-action="connect"]', (b) => b.disabled), true);
  assert.match(await text(page, '.hero .note'), /fully off/);
  await page.click('.console-row[data-id="F4000AAAA1111"]');
  assert.equal(await page.$eval('[data-action="connect"]', (b) => b.disabled), false);
});
await check('controller module lists the detected pad with a cleaned-up name', async () => {
  assert.equal(await text(page, '.pad b'), 'Xbox Wireless Controller');
});
await check('quality setting is applied immediately and saved through the bridge', async () => {
  await page.click('.sheet [data-key="quality"][data-value="1080p"]');
  await page.waitForFunction(() => document.querySelector('.sheet [data-key="quality"][data-value="1080p"]').getAttribute('aria-checked') === 'true');
  await page.selectOption('.sheet select[data-setting="maxBitrateMbps"]', '20');
  await page.waitForFunction(() => document.querySelector('.sheet select').value === '20');
});

// 4. connect and stream
await page.click('[data-action="connect"]');
await check('connect shows the steps, then the live picture with a populated readout', async () => {
  await page.waitForSelector('.steps');
  await page.waitForSelector('.stream-ui', { timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#hud-fps').textContent !== '\u2014' && document.querySelector('#hud-rate').textContent !== '\u2014', null, { timeout: 15000 });
  assert.equal(await page.$eval('#screen', (v) => !v.paused && v.videoWidth > 0), true);
  assert.notEqual(await text(page, '#hud-q'), 'Measuring');
});
await check('the saved bitrate hint (20 Mbps) was put in the offer; 1080p was requested from the console', async () => {
  const offer = await page.evaluate(() => window.__mock.pc.remoteDescription.sdp);
  assert.match(offer, /b=AS:20000/);
  const dims = await page.evaluate(() => {
    const dc = window.__mock.got.message.map((m) => JSON.parse(m)).find((m) => m.target === '/streaming/characteristics/dimensionschanged');
    return dc && JSON.parse(dc.content);
  });
  assert.equal(dims.horizontal, 1920);
  assert.equal(dims.vertical, 1080);
});

await check('keyboard input reaches the console as controller packets (Enter = A, stick keys, release)', async () => {
  const frames = async () => (await page.evaluate(() => window.__mock.got.input.map((b) => Array.from(new Uint8Array(b)))))
    .map((a) => new Uint8Array(a).buffer)
    .filter((buf) => new DataView(buf).getUint16(0, true) === 2) // gamepad reports only; metadata is 15 bytes
    .map(decodeGamepadPacket);
  const before = (await frames()).length;
  assert.ok(before >= 0);
  await page.keyboard.down('Enter');
  await page.keyboard.down('KeyD');
  await page.waitForTimeout(250);
  const during = (await frames()).slice(before).map((p) => p.frames[0]);
  assert.ok(during.some((f) => (f.buttons & 16) === 16 && f.lx > 30000), 'A pressed and left stick pushed right');
  await page.keyboard.up('Enter');
  await page.keyboard.up('KeyD');
  await page.waitForTimeout(250);
  const last = (await frames()).at(-1).frames[0];
  assert.equal(last.buttons, 0);
  assert.equal(last.lx, 0);
  const seqs = (await frames()).map((p) => p.sequence).filter((n) => n > 0);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), 'sequence numbers only go up');
});
await check('the on-screen Xbox button presses Nexus briefly', async () => {
  const mark = await page.evaluate(() => window.__mock.got.input.length);
  await page.mouse.move(600, 500);
  await page.click('[data-action="guide"]');
  await page.waitForTimeout(300);
  const nexus = await page.evaluate((m) => window.__mock.got.input.slice(m).map((b) => new DataView(b).getUint16(15 + 1, true)), mark);
  assert.ok(nexus.some((b) => (b & 2) === 2), 'Nexus bit seen');
});
await check('H hides every control; H again brings them back; the backtick toggles the readout', async () => {
  await page.keyboard.press('KeyH');
  await page.waitForFunction(() => document.querySelector('#stream-ui').classList.contains('quiet'));
  await page.mouse.move(300, 300);
  await page.waitForTimeout(200);
  assert.equal(await page.$eval('#stream-ui', (e) => e.classList.contains('quiet')), true, 'mouse movement must not bring hidden controls back');
  await page.keyboard.press('KeyH');
  await page.waitForFunction(() => !document.querySelector('#stream-ui').classList.contains('quiet'));
  await page.keyboard.press('Backquote');
  await page.waitForFunction(() => document.querySelector('#hud').classList.contains('off'));
  await page.keyboard.press('Backquote');
  await page.waitForFunction(() => !document.querySelector('#hud').classList.contains('off'));
});
await check('controls fade out by themselves when the mouse is idle and return on movement', async () => {
  await page.mouse.move(310, 310);
  await page.waitForTimeout(3400);
  assert.equal(await page.$eval('#stream-ui', (e) => e.classList.contains('quiet')), true);
  assert.equal(await page.$eval('body', (b) => b.classList.contains('idle-cursor')), true);
  await page.mouse.move(420, 380);
  await page.waitForFunction(() => !document.querySelector('#stream-ui').classList.contains('quiet'));
});
await check('fullscreen button asks the main process and flips its icon', async () => {
  await page.click('#btn-fs');
  await page.waitForFunction(() => document.body.classList.contains('is-fullscreen'));
  await page.click('#btn-fs');
  await page.waitForFunction(() => !document.body.classList.contains('is-fullscreen'));
});

// 5. the console drops: automatic reconnect
await check('when the console disappears the app reconnects by itself and the picture returns', async () => {
  await page.evaluate(() => window.__mock.pc.close());
  await page.waitForSelector('.reconnect', { timeout: 20000 });
  assert.match(await text(page, '.reconnect h2'), /Reconnecting to Living Room/);
  await page.waitForFunction(() => !document.querySelector('.reconnect') && document.querySelector('#screen').videoWidth > 0 && !document.querySelector('#screen').paused, null, { timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#hud-fps').textContent !== '\u2014', null, { timeout: 15000 });
});

// 5b. stopping while it is reconnecting must not leave a session running in the background
await check('Stop on the "Reconnecting" overlay returns to the dashboard and nothing reconnects afterwards', async () => {
  await page.mouse.move(640, 650);
  await page.evaluate(() => window.__mock.pc.close());
  await page.waitForSelector('.reconnect', { timeout: 20000 });
  const creates = await page.evaluate(() => window.__sessionCreates);
  await page.click('.reconnect [data-action="disconnect"]');
  await page.waitForSelector('.dash');
  await page.waitForTimeout(5000);
  assert.equal(await page.$('.stream-ui'), null, 'no streaming screen came back');
  assert.equal(await page.evaluate(() => window.__sessionCreates), creates, 'no new session was requested');
  assert.equal(await page.$eval('#screen', (v) => v.srcObject === null), true);
  // and a fresh connection still works afterwards
  await page.click('[data-action="connect"]');
  await page.waitForSelector('.stream-ui', { timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#hud-fps').textContent !== '\u2014', null, { timeout: 15000 });
});

// 6. disconnect
await check('Disconnect ends the session and returns to the dashboard', async () => {
  await page.mouse.move(640, 700);
  await page.click('[data-action="disconnect"]');
  await page.waitForSelector('.dash');
  assert.equal(await page.$eval('#screen', (v) => v.srcObject === null), true);
  assert.equal(await page.evaluate(() => window.__mock === null || window.__mock === undefined || window.__mock.pc.connectionState === 'closed'), true);
});
await page.close();

// 7. failures are explained
page = await open('?s=fail-connect');
await check('a console that never registers shows the plain-language steps, and technical details can be copied', async () => {
  await page.waitForSelector('[data-action="connect"]');
  await page.click('[data-action="connect"]');
  await page.waitForSelector('.panel h1');
  assert.match(await text(page, '.panel'), /not registered with the streaming service/);
  assert.match(await text(page, '.panel'), /Remote features/);
  await page.click('.diag summary');
  await page.click('[data-action="copy-diag"]');
  await page.waitForFunction(() => window.__clipboard.includes('--- app log (redacted) ---'));
  await page.click('[data-action="back"]');
  await page.waitForSelector('.dash');
});
await page.close();

// 8. cancel while connecting
page = await open('?s=dash&slow');
await check('Cancel while connecting returns to the dashboard and ends the session', async () => {
  await page.waitForSelector('[data-action="connect"]');
  await page.click('[data-action="connect"]');
  await page.waitForSelector('.steps');
  await page.click('[data-action="cancel-connect"]');
  await page.waitForSelector('.dash');
  await page.waitForTimeout(1500);
  assert.equal(await page.$('.stream-ui'), null, 'must not jump into streaming after cancel');
});
await page.close();

// 9. empty account and network failure
page = await open('?s=empty');
await check('no consoles: setup guidance is shown', async () => {
  await page.waitForSelector('.help');
  assert.match(await text(page, '.help'), /Remote features/);
});
await page.close();
page = await open('?s=error');
await check('a failed console lookup is explained with a retry button', async () => {
  await page.waitForSelector('.inline-error');
  assert.match(await text(page, '.inline-error'), /Could not reach Microsoft or Xbox services/);
  assert.ok(await page.$('[data-action="refresh"]'));
});
await page.close();

await browser.close();
server.close();
if (problems.length) { failures++; console.log(`\nPage errors:\n${problems.join('\n')}`); }
console.log(failures ? `\n${failures} check(s) failed` : '\nAll UI flow checks passed (no page or console errors)');
process.exit(failures ? 1 : 0);
