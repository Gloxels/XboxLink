'use strict';
// Loads the real src/main/main.js with a fake `electron` module and drives every IPC handler against
// a fake Microsoft sign-in and a local fake Xbox streaming service. It checks our glue code
// (validation, trust checks, session lifecycle, events, window hardening) - not Electron itself.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { URLS } = require('../src/main/auth');
const { startMockXHome } = require('../testlib/mock-xhome');

const jwt = (payload) => `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.x`;

function makeFakeElectron(userData) {
  const handlers = new Map();
  const sent = [];
  const calls = { switches: [], externals: [], clipboard: [], fullscreen: [], menu: [], quit: false };
  const appListeners = {};
  const webContents = {
    listeners: {},
    send: (channel, payload) => sent.push({ channel, payload }),
    setWebRTCIPHandlingPolicy: (p) => { calls.webrtcPolicy = p; },
    setWindowOpenHandler: (fn) => { calls.windowOpenHandler = fn; },
    on(ev, fn) { (this.listeners[ev] ||= []).push(fn); },
    toggleDevTools() {},
  };
  class BrowserWindow {
    constructor(opts) { BrowserWindow.last = this; this.opts = opts; this.webContents = webContents; this._fs = false; this._l = {}; }
    on(ev, fn) { (this._l[ev] ||= []).push(fn); }
    once(ev, fn) { (this._l[ev] ||= []).push(fn); }
    loadFile(f) { this.loaded = f; }
    show() { this.shown = true; }
    isDestroyed() { return false; }
    isMinimized() { return false; }
    restore() {}
    focus() {}
    isFullScreen() { return this._fs; }
    setFullScreen(v) { this._fs = !!v; calls.fullscreen.push(!!v); (this._l[v ? 'enter-full-screen' : 'leave-full-screen'] || []).forEach((f) => f()); }
  }
  const app = {
    commandLine: { appendSwitch: (a, b) => calls.switches.push([a, b]) },
    requestSingleInstanceLock: () => true,
    on: (ev, fn) => { (appListeners[ev] ||= []).push(fn); },
    whenReady: () => Promise.resolve(),
    getPath: () => userData,
    getVersion: () => '0.1.0',
    getLocale: () => 'en-GB',
    isPackaged: true,
    quit() { calls.quit = true; },
    exit() { calls.exit = true; },
  };
  const electron = {
    app, BrowserWindow,
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    shell: { openExternal: async (u) => { calls.externals.push(u); } },
    session: { defaultSession: { setPermissionRequestHandler: (fn) => { calls.permReq = fn; }, setPermissionCheckHandler: (fn) => { calls.permCheck = fn; } } },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`enc:${s}`), decryptString: (b) => b.toString().slice(4) },
    Menu: { setApplicationMenu: (m) => calls.menu.push(m) },
    clipboard: { writeText: (t) => calls.clipboard.push(t) },
  };
  return { electron, handlers, sent, calls, appListeners, webContents, BrowserWindow };
}

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, headers: new Headers(), text: async () => JSON.stringify(body) });

test('main process: IPC surface, validation, trust checks and the full session lifecycle', async (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'xboxlink-main-'));
  const mock = await startMockXHome({ states: ['Provisioning', 'Provisioned'] });
  const fake = makeFakeElectron(userData);

  // fake Microsoft / Xbox sign-in; everything else (the local streaming service) goes to the real fetch
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u === URLS.deviceCode) return json(200, { device_code: 'D', user_code: 'ABCD1234', verification_uri: 'https://www.microsoft.com/link', expires_in: 900, interval: 1 });
    if (u === URLS.token) return json(200, { access_token: 'A', refresh_token: 'R', id_token: jwt({ name: 'Pat Player' }) });
    if (u === URLS.xblUser) return json(200, { Token: 'U' });
    if (u === URLS.xsts) return json(200, { Token: 'X' });
    if (u === URLS.gssvLogin) return json(200, { gsToken: 'GS', durationInSeconds: 3600, offeringSettings: { regions: [{ name: 'Local', baseUri: mock.baseUri, isDefault: true }] } });
    return realFetch(url, init);
  };
  const origLoad = Module._load;
  Module._load = function patched(request, ...rest) { return request === 'electron' ? fake.electron : origLoad.call(this, request, ...rest); };

  t.after(async () => {
    Module._load = origLoad;
    globalThis.fetch = realFetch;
    await mock.close();
  });

  require('../src/main/main.js');
  for (let i = 0; i < 50 && !fake.handlers.has('app:getState'); i++) await new Promise((r) => setTimeout(r, 10));
  const win = fake.BrowserWindow.last;
  assert.ok(win, 'a window was created');
  const call = (channel, ...args) => fake.handlers.get(channel)({ sender: fake.webContents }, ...args);
  const events = (channel) => fake.sent.filter((m) => m.channel === channel).map((m) => m.payload);

  await t.test('window and session hardening', async () => {
    assert.deepEqual(fake.calls.switches, [['disable-features', 'WebRtcHideLocalIpsWithMdns']]);
    assert.equal(win.opts.webPreferences.contextIsolation, true);
    assert.equal(win.opts.webPreferences.nodeIntegration, false);
    assert.equal(win.opts.webPreferences.sandbox, true);
    assert.equal(win.opts.webPreferences.backgroundThrottling, false);
    assert.equal(fake.calls.webrtcPolicy, 'default_public_and_private_interfaces');
    assert.deepEqual(fake.calls.menu, [null]);
    assert.ok(win.loaded.endsWith(path.join('renderer', 'index.html')));
    let granted = 'unset';
    fake.calls.permReq(fake.webContents, 'media', (ok) => { granted = ok; });
    assert.equal(granted, false, 'no browser permissions are granted');
    assert.equal(fake.calls.permCheck(), false);
    assert.deepEqual(fake.calls.windowOpenHandler({ url: 'https://evil.example/' }), { action: 'deny' });
    assert.deepEqual(fake.calls.externals, []);
  });

  await t.test('calls from anything but our window are refused', async () => {
    const res = await fake.handlers.get('app:getState')({ sender: {} });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'FORBIDDEN');
  });

  await t.test('initial state: not signed in, defaults, protocol constants delivered to the renderer', async () => {
    const res = await call('app:getState');
    assert.equal(res.ok, true);
    assert.equal(res.data.version, '0.1.0');
    assert.equal(res.data.auth.signedIn, false);
    assert.equal(res.data.settings.quality, 'auto');
    assert.deepEqual(res.data.protocol.channels.map((c) => c.label), ['chat', 'control', 'input', 'message']);
    assert.equal(res.data._readme, undefined);
  });

  await t.test('consoles cannot be listed before signing in', async () => {
    const res = await call('consoles:list');
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'NOT_SIGNED_IN');
  });

  await t.test('sign-in: device code is pushed to the window, then the state is signed in and persisted encrypted', async () => {
    const res = await call('auth:signIn');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.data.signedIn, true);
    assert.equal(res.data.profile.name, 'Pat Player');
    assert.equal(events('auth:device-code')[0].userCode, 'ABCD1234');
    assert.equal(events('auth:state').at(-1).signedIn, true);
    const raw = fs.readFileSync(path.join(userData, 'secrets.bin'), 'utf8');
    assert.ok(!raw.includes('refreshToken'), 'nothing readable on disk');
    assert.ok(Buffer.from(raw, 'base64').toString().startsWith('enc:'), 'stored through the OS encryption wrapper');
  });

  await t.test('settings: valid keys saved, invalid keys reported', async () => {
    const res = await call('settings:update', { quality: '720p', aspect: 'nope' });
    assert.equal(res.data.settings.quality, '720p');
    assert.deepEqual(res.data.rejected, ['aspect']);
  });

  await t.test('consoles are listed through the streaming service', async () => {
    const res = await call('consoles:list');
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.deepEqual(res.data.map((c) => c.name), ['Living Room', 'Office']);
  });

  await t.test('session arguments are validated', async () => {
    assert.equal((await call('session:create', '../etc/passwd')).error.code, 'BAD_ARGUMENT');
    assert.equal((await call('session:create', '')).error.code, 'BAD_ARGUMENT');
    assert.equal((await call('session:create', 'x'.repeat(65))).error.code, 'BAD_ARGUMENT');
    assert.equal((await call('session:sdp', 'nope', 'v=0')).error.code, 'NO_SESSION');
  });

  let sessionId;
  await t.test('session: play -> wait for provisioning -> progress events -> session id', async () => {
    const res = await call('session:create', 'F4000AAAA', 'Living Room', 'Xbox Series X');
    assert.equal(res.ok, true, JSON.stringify(res));
    sessionId = res.data.sessionId;
    assert.equal(sessionId, 'sess1');
    const steps = events('session:state').map((e) => e.step);
    assert.deepEqual(steps.filter((s, i) => steps.indexOf(s) === i), ['requesting', 'waking', 'provisioned', 'negotiating']);
    const play = mock.seen.find((r) => r.url === '/v5/sessions/home/play');
    assert.equal(play.auth, 'Bearer GS');
    assert.equal(play.body.serverId, 'F4000AAAA');
    assert.equal(play.body.settings.locale, 'en-GB', 'the app locale is sent');
    const state = await call('app:getState');
    assert.equal(state.data.settings.recentConsoles[0].serverId, 'F4000AAAA');
    assert.equal(state.data.settings.lastConsoleId, 'F4000AAAA');
  });

  await t.test('SDP and ICE are relayed only for the active session', async () => {
    assert.equal((await call('session:sdp', 'other-session', 'v=0')).error.code, 'NO_SESSION');
    const sdp = await call('session:sdp', sessionId, 'v=0\r\nOFFER');
    assert.equal(sdp.data, 'v=0\r\nANSWER');
    assert.equal((await call('session:ice', sessionId, [])).error.code, 'BAD_ARGUMENT');
    const ice = await call('session:ice', sessionId, [{ candidate: 'a=candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMLineIndex: '0', sdpMid: '0' }]);
    assert.equal(ice.ok, true, JSON.stringify(ice));
    assert.equal(ice.data.length, 1);
    assert.match(ice.data[0].candidate, /192\.168\.1\.50/);
    const text = JSON.stringify({ candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' });
    assert.equal((await call('session:ice', sessionId, [text])).ok, true, 'JSON-text candidates are accepted');
    const posts = mock.seen.filter((r) => r.method === 'POST' && r.url.endsWith('/ice'));
    assert.equal(posts.at(-1).body.candidates[0], text, 'and relayed unchanged');
    assert.equal((await call('session:ice', sessionId, [42])).error.code, 'BAD_ARGUMENT');
    assert.equal((await call('session:ice', sessionId, ['x'.repeat(2049)])).error.code, 'BAD_ARGUMENT');
  });

  await t.test('ending the session deletes it on the service and stops further relaying', async () => {
    assert.equal((await call('session:end')).ok, true);
    assert.ok(mock.seen.some((r) => r.method === 'DELETE' && r.url === '/v5/sessions/home/sess1'));
    assert.equal((await call('session:sdp', sessionId, 'v=0')).error.code, 'NO_SESSION');
  });

  await t.test('shell links are limited to https Microsoft/Xbox/GitHub hosts', async () => {
    assert.equal((await call('shell:open', 'https://www.microsoft.com/link')).ok, true);
    assert.equal((await call('shell:open', 'https://login.live.com/x')).ok, true);
    for (const bad of ['http://microsoft.com/', 'https://microsoft.com.evil.example/', 'https://evil.example/microsoft.com', 'file:///C:/Windows/notepad.exe', 'javascript:alert(1)', 'ms-settings:']) {
      assert.equal((await call('shell:open', bad)).ok, false, bad);
    }
    assert.deepEqual(fake.calls.externals, ['https://www.microsoft.com/link', 'https://login.live.com/x']);
  });

  await t.test('clipboard and fullscreen helpers', async () => {
    assert.equal((await call('clipboard:write', 'ABCD1234')).ok, true);
    assert.equal((await call('clipboard:write', 'x'.repeat(20001))).ok, false);
    assert.deepEqual(fake.calls.clipboard, ['ABCD1234']);
    assert.equal((await call('window:fullscreen', true)).data, true);
    assert.equal(events('window:fullscreen').at(-1), true);
    assert.equal((await call('window:fullscreen', false)).data, false);
    assert.equal(events('window:fullscreen').at(-1), false);
  });

  await t.test('quitting while streaming ends the session first, then quits', async () => {
    assert.equal((await call('session:create', 'F4000AAAA', 'Living Room', 'Xbox Series X')).ok, true);
    const before = mock.seen.filter((r) => r.method === 'DELETE').length;
    let prevented = false;
    fake.appListeners['before-quit'][0]({ preventDefault: () => { prevented = true; } });
    for (let i = 0; i < 100 && !fake.calls.quit; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(prevented, true);
    assert.equal(fake.calls.quit, true);
    assert.equal(mock.seen.filter((r) => r.method === 'DELETE').length, before + 1);
  });

  await t.test('sign-out clears the stored sign-in', async () => {
    const res = await call('auth:signOut');
    assert.equal(res.data.signedIn, false);
    assert.equal(fs.existsSync(path.join(userData, 'secrets.bin')), false);
    assert.equal((await call('consoles:list')).error.code, 'NOT_SIGNED_IN');
  });
});
