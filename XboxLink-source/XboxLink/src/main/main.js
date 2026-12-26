'use strict';

const path = require('node:path');
const { app, BrowserWindow, ipcMain, shell, session, safeStorage, Menu, clipboard } = require('electron');
const { createLogger } = require('./logger');
const { createHttp } = require('./http');
const { createStore } = require('./store');
const { loadProtocol } = require('./protocol-config');
const { Auth } = require('./auth');
const { XHomeClient } = require('./xhome');
const { serializeError, XboxLinkError } = require('./errors');

// Chromium hides LAN addresses behind random ".local" names (mDNS). The console cannot resolve them,
// which would break direct LAN streaming. This must be set before the app is ready.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');

const logger = createLogger();
const log = logger.log;

const EXTERNAL_HOSTS = ['microsoft.com', 'live.com', 'xbox.com', 'microsoftonline.com', 'github.com'];
function isAllowedExternal(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' && EXTERNAL_HOSTS.some((h) => x.hostname === h || x.hostname.endsWith(`.${h}`));
  } catch { return false; }
}

let win = null;
let store; let auth; let xhome; let protocol;
let active = null; // { abort, session, keepaliveTimer, ended }
let quitting = false;

const send = (channel, payload) => {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
};

// ---- IPC plumbing ----------------------------------------------------------------------------

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!win || event.sender !== win.webContents) {
      return { ok: false, error: { code: 'FORBIDDEN', message: 'Blocked request.' } };
    }
    try {
      return { ok: true, data: await fn(...args) };
    } catch (err) {
      if (err instanceof XboxLinkError || (err && err.name === 'AbortError')) log('warn', 'ipc', `${channel}: ${err.message}`);
      else log('error', 'ipc', `${channel}: ${(err && err.stack) || err}`);
      return { ok: false, error: serializeError(err) };
    }
  });
}

const str = (v, max, what) => {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) throw new XboxLinkError('BAD_ARGUMENT', `Invalid ${what}.`);
  return v;
};

// ---- session lifecycle -----------------------------------------------------------------------

async function teardown(rec) {
  if (!rec || rec.ended) return;
  rec.ended = true;
  if (rec.keepaliveTimer) clearInterval(rec.keepaliveTimer);
  rec.abort.abort();
  if (rec.session) await xhome.stop(rec.session);
  if (active === rec) active = null;
}

function startKeepalive(rec, cfg) {
  const every = Math.max(10_000, cfg.keepAliveSeconds ? cfg.keepAliveSeconds * 1000 : protocol.timers.restKeepaliveEveryMs);
  rec.keepaliveTimer = setInterval(async () => {
    if (rec.ended) return;
    try {
      const r = await xhome.keepalive(rec.session);
      if (r.expected) {
        clearInterval(rec.keepaliveTimer);
        rec.keepaliveTimer = null;
        log('info', 'session', 'REST keepalive is not accepted after setup (expected); the data channel keeps the session alive.');
      }
    } catch (e) {
      log('warn', 'session', `Keepalive failed: ${e.message}`);
    }
  }, every);
}

async function createStream(serverId, name, type) {
  await teardown(active);
  const rec = { abort: new AbortController(), session: null, keepaliveTimer: null, ended: false };
  active = rec;
  const emit = (step, extra = {}) => send('session:state', { step, ...extra });
  try {
    emit('requesting');
    rec.session = await xhome.createSession(serverId, { locale: app.getLocale() || 'en-US', signal: rec.abort.signal });
    emit('waking');
    await xhome.waitForProvisioned(rec.session, {
      signal: rec.abort.signal,
      onState: (raw) => emit(raw === 'Provisioned' ? 'provisioned' : 'waking', { raw }),
    });
    const cfg = await xhome.getConfiguration(rec.session).catch(() => ({ keepAliveSeconds: 0 }));
    startKeepalive(rec, cfg);
    store.rememberConsole({ serverId, name, type });
    emit('negotiating');
    log('info', 'session', 'Console provisioned; ready for WebRTC negotiation.');
    return { sessionId: rec.session.id };
  } catch (err) {
    await teardown(rec);
    throw err;
  }
}

function requireActive(sessionId) {
  if (!active || active.ended || !active.session || active.session.id !== sessionId) {
    throw new XboxLinkError('NO_SESSION', 'There is no active streaming session.', { hint: 'Connect to your console again.' });
  }
  return active;
}

// ---- IPC handlers ----------------------------------------------------------------------------

function registerIpc() {
  handle('app:getState', async () => ({
    version: app.getVersion(),
    platform: process.platform,
    settings: store.getSettings(),
    protocol,
    auth: auth.snapshot(),
    fullscreen: !!(win && win.isFullScreen()),
  }));

  handle('settings:update', async (patch) => store.updateSettings(patch));

  handle('auth:signIn', async () => { await auth.signIn(); return auth.snapshot(); });
  handle('auth:cancel', async () => { auth.cancelSignIn(); return true; });
  handle('auth:signOut', async () => { await teardown(active); auth.signOut(); return auth.snapshot(); });

  handle('consoles:list', async () => xhome.listConsoles());

  handle('session:create', async (serverId, name, type) => {
    str(serverId, 64, 'console id');
    if (!/^[A-Za-z0-9_-]+$/.test(serverId)) throw new XboxLinkError('BAD_ARGUMENT', 'Invalid console id.');
    return createStream(serverId, String(name || 'Xbox').slice(0, 80), String(type || '').slice(0, 40));
  });
  handle('session:sdp', async (sessionId, offerSdp) => {
    const rec = requireActive(str(sessionId, 80, 'session id'));
    return xhome.exchangeSdp(rec.session, str(offerSdp, 200_000, 'offer'), { signal: rec.abort.signal });
  });
  handle('session:ice', async (sessionId, candidates) => {
    const rec = requireActive(str(sessionId, 80, 'session id'));
    if (!Array.isArray(candidates) || candidates.length === 0 || candidates.length > 64) throw new XboxLinkError('BAD_ARGUMENT', 'Invalid candidate list.');
    // each candidate is either a JSON text (the console's format) or an object carrying a candidate string
    const clean = candidates.map((c) => {
      if (typeof c === 'string') return str(c, 2048, 'candidate');
      return { ...c, candidate: str(c && c.candidate, 512, 'candidate') };
    });
    return xhome.exchangeIce(rec.session, clean, { signal: rec.abort.signal });
  });
  handle('session:end', async () => { await teardown(active); return true; });
  handle('session:cancel', async () => { await teardown(active); return true; });

  handle('window:fullscreen', async (flag) => { win.setFullScreen(!!flag); return win.isFullScreen(); });
  handle('shell:open', async (url) => {
    if (!isAllowedExternal(url)) throw new XboxLinkError('BAD_ARGUMENT', 'That link is not allowed.');
    await shell.openExternal(url);
    return true;
  });
  handle('log:dump', async () => logger.dump());
  handle('clipboard:write', async (text) => { clipboard.writeText(str(text, 20_000, 'text')); return true; });

  auth.on('device-code', (info) => send('auth:device-code', info));
  auth.on('state', (snap) => send('auth:state', snap));
  logger.subscribe((entry) => send('log:entry', entry));
}

// ---- window ----------------------------------------------------------------------------------

function hardenSession() {
  const ses = session.defaultSession;
  // XboxLink needs no camera, microphone, notification or similar permissions.
  ses.setPermissionRequestHandler((_wc, _permission, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
}

function toggleFullscreen() {
  if (win) win.setFullScreen(!win.isFullScreen());
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'XboxLink',
    backgroundColor: '#101216',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#e9edf2', height: 44 },
    webPreferences: {
      preload: path.join(__dirname, '../preload/preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: false, // keep input polling and stats running while another window has focus
      spellcheck: false,
    },
  });

  win.webContents.setWebRTCIPHandlingPolicy('default_public_and_private_interfaces');
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternal(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') {
      event.preventDefault();
      toggleFullscreen();
    } else if (!app.isPackaged && input.control && input.shift && String(input.key).toLowerCase() === 'i') {
      win.webContents.toggleDevTools();
    }
  });

  win.on('enter-full-screen', () => send('window:fullscreen', true));
  win.on('leave-full-screen', () => send('window:fullscreen', false));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });

  win.loadFile(path.join(__dirname, '../renderer/index.html'));
}

async function start() {
  const dataDir = app.getPath('userData');
  store = createStore({ dir: dataDir, crypto: safeStorage, log });
  protocol = loadProtocol({
    baseFile: path.join(__dirname, '../shared/protocol.json'),
    overrideFile: path.join(dataDir, 'protocol-override.json'),
    log,
  });
  const http = createHttp({ log });
  auth = new Auth({
    http, store, log,
    getClientId: () => store.getSettings().clientId,
    getGssvClient: () => protocol.gssvClientHeader,
  });
  xhome = new XHomeClient({ http, auth, protocol, log });

  Menu.setApplicationMenu(null);
  hardenSession();
  createWindow();
  registerIpc();
  log('info', 'app', `XboxLink ${app.getVersion()} started (Electron ${process.versions.electron}, Chromium ${process.versions.chrome}).`);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  app.whenReady().then(start);
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    if (quitting || !active) return;
    quitting = true;
    event.preventDefault();
    const force = setTimeout(() => app.exit(0), 5000); // never hang on exit
    teardown(active).finally(() => { clearTimeout(force); app.quit(); });
  });
}
