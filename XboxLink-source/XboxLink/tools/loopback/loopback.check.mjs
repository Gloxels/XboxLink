// Runs StreamConnection against an in-page fake console in a real Chromium (needs: npm i --no-save playwright).
// It checks OUR side of the protocol (channels, handshake order, packet sizes, stats, failure handling).
// It cannot prove the real console behaves the same way - see VERIFY.md.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { console.error('Playwright is not installed: npm i --no-save playwright && npx playwright install chromium'); process.exit(2); }

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../src');
const types = { '.js': 'text/javascript', '.json': 'application/json', '.html': 'text/html', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x').pathname;
  let file;
  if (url === '/') file = path.join(here, 'loopback.html');
  else if (url.startsWith('/shared/')) file = path.join(root, url);
  else if (url.startsWith('/__preview/')) file = path.join(here, '../preview', url.slice('/__preview/'.length));
  else file = path.join(root, 'renderer', url);
  if (!file.startsWith(root) && !file.startsWith(here) && !file.startsWith(path.join(here, '../preview'))) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch({ args: ['--disable-features=WebRtcHideLocalIpsWithMdns', '--autoplay-policy=no-user-gesture-required'] });
let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`ok   ${name}`); } catch (e) { failures++; console.log(`FAIL ${name}\n     ${e.message.split('\n').join('\n     ')}`); }
};

async function scenario(name) {
  const page = await browser.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(base);
  await page.waitForFunction(() => window.ready === true);
  const out = await page.evaluate((n) => window[n](), name);
  await page.close();
  return out;
}

const happy = await scenario('scenarioHappyPath');
await check('data channels open in the documented order with the documented protocol strings', () => {
  assert.deepEqual(happy.opened.map((o) => o[0]).sort(), ['chat', 'control', 'input', 'message']);
  const byLabel = Object.fromEntries(happy.opened.map((o) => [o[0], o]));
  assert.equal(byLabel.chat[1], 'chatV1');
  assert.equal(byLabel.control[1], 'controlV1');
  assert.equal(byLabel.input[1], '1.0');
  assert.equal(byLabel.message[1], 'messageV1');
  assert.ok(Object.values(byLabel).every((o) => o[2] === true), 'all channels ordered');
});
await check('handshake: Handshake first, then (after the ack) control auth + gamepad, input metadata, six config messages', () => {
  assert.equal(happy.handshakeFirst.type, 'Handshake');
  assert.ok(happy.control.some((m) => m.message === 'authorizationRequest' && m.accessKey));
  assert.ok(happy.control.some((m) => m.message === 'gamepadChanged' && m.gamepadIndex === 0 && m.wasAdded === true));
  assert.equal(happy.inputSizes[0], 15, 'client metadata report is 15 bytes');
  assert.equal(happy.metadataReportType, 8);
  assert.equal(happy.configTargets.length, 6);
  assert.equal(happy.configTargets.at(-1), '/streaming/characteristics/dimensionschanged');
});
await check('gamepad packets are 38 bytes for one controller and decode to what was sent', () => {
  assert.equal(happy.inputSizes.at(-1), 38);
  const f = happy.lastGamepad.frames[0];
  assert.equal(happy.lastGamepad.reportType, 2);
  assert.equal(f.buttons, 16 | 256);
  assert.equal(f.lx, 16000);
  assert.equal(f.lt, 65535);
  assert.ok(happy.lastGamepad.sequence >= 1);
});
await check('keyframe request reaches the control channel', () => {
  assert.ok(happy.control.some((m) => m.message === 'videoKeyframeRequested'));
});
await check('video arrives, plays, and its size is read from real WebRTC stats', () => {
  assert.equal(happy.videoPlaying, true);
  assert.deepEqual(happy.videoSize, [640, 360]);
  assert.ok(happy.statsCount >= 2, `stats samples: ${happy.statsCount}`);
  assert.equal(happy.lastStats.w, 640);
  assert.equal(happy.lastStats.h, 360);
  assert.ok(happy.lastStats.fps > 0);
  assert.equal(happy.lastStats.path.length > 0, true);
});
await check('offer is restricted to H.264 (when available) and carries the bitrate hint', () => {
  assert.equal(happy.hasOfferBandwidth, true);
  assert.equal(happy.offerHasH264Only, true);
});
await check('candidates are sent as JSON texts in the documented field order, with no end marker', () => {
  assert.equal(happy.wireAllStrings, true);
  assert.ok(happy.wireCandidates.length >= 1);
  assert.ok(happy.wireCandidates.every((c) => c === 'candidate:'), 'native candidate text, no a= prefix');
  assert.ok(happy.wireKeys.every((k) => k.startsWith('candidate,sdpMid,sdpMLineIndex')), happy.wireKeys.join(' | '));
  assert.ok(happy.traceAll.some((l) => /Answer applied \(\d+ candidates? inside it\)/.test(l)), 'trace says how many candidates the answer had');
  assert.ok(happy.traceAll.some((l) => /Sent \d+ candidates \(host x\d+/.test(l)), 'trace summarises local candidate kinds');
});
await check('the trace records what the console said and what is arriving', () => {
  assert.ok(happy.traceAll.some((l) => /message: \{.*HandshakeAck/.test(l)), 'console messages are logged in full');
  assert.ok(happy.traceAll.some((l) => /keyframe requested/.test(l)));
  assert.ok(happy.traceAll.some((l) => /video track unmuted/.test(l)), 'shows when media starts flowing');
  assert.ok(happy.traceAll.some((l) => /rx video \d+ pkts .*frames \d+\/[1-9]\d* /.test(l)), 'a stats line with decoded frames');
});
await check('step order and clean shutdown', () => {
  assert.deepEqual(happy.steps, ['negotiating', 'connecting', 'video', 'streaming']);
  assert.equal(happy.endedCalls, 1);
  assert.equal(happy.srcObjectAfterStop, null);
  assert.equal(happy.stateAfterStop, 'closed');
});

const noRoute = await scenario('scenarioNoRoute');
await check('no route to the console -> CONNECT_TIMEOUT with a hint, and the session is ended', () => {
  assert.equal(noRoute.error.code, 'CONNECT_TIMEOUT');
  assert.match(noRoute.error.hint, /UDP/);
  assert.equal(noRoute.ended, 1);
  assert.equal(noRoute.state, 'closed');
});

const stall = await scenario('scenarioStall');
await check('a frozen picture is detected even though the peer still says "connected" (keyframe nudge, then stalled)', () => {
  assert.equal(stall.stalled, true);
  assert.ok(stall.nudges >= 1, `keyframe nudges: ${stall.nudges}`);
});

const noVideo = await scenario('scenarioNoVideo');
await check('connected but no video: NO_VIDEO with a specific explanation, keyframes asked for each second, and a stats line in the trace', () => {
  assert.equal(noVideo.error.code, 'NO_VIDEO');
  assert.match(noVideo.error.message, /did not start a video stream|not sending video/);
  assert.ok(noVideo.error.hint.length > 20);
  assert.ok(noVideo.keyframes >= 2, `keyframe requests: ${noVideo.keyframes}`);
  assert.ok(noVideo.trace.some((l) => /rx video: no inbound stream|rx video \d+ pkts/.test(l)), noVideo.trace.join('\n'));
  assert.equal(noVideo.ended, 1);
  assert.equal(noVideo.state, 'closed');
});

const noAck = await scenario('scenarioNoAck');
await check('until the console acknowledges the handshake, no input is sent', () => {
  assert.equal(noAck.handshakeDone, false);
  assert.equal(noAck.droppedBeforeHandshake, true);
  assert.equal(noAck.inputPackets, 0);
});

await browser.close();
server.close();
console.log(failures ? `\n${failures} check(s) failed` : '\nAll loopback checks passed');
process.exit(failures ? 1 : 0);
