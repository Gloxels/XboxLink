// Pretends to be the Electron preload bridge so the real renderer can run in any browser.
// Scenarios (?s=): dash (default) | signin | signin-code | empty | error | fail-connect
// Options: &slow (slower steps), &pad (fake controller connected)
import { MockConsole } from '/__preview/mock-console.js';

const params = new URLSearchParams(location.search);
const scenario = params.get('s') || 'dash';
const slow = params.has('slow');
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const listeners = new Map();
const emit = (channel, payload) => (listeners.get(channel) || []).forEach((fn) => fn(payload));
window.__emit = emit;
window.__clipboard = '';

let settings = {
  quality: 'auto', maxBitrateMbps: 0, aspect: 'contain', showStats: true, autoHideControls: true, keyboardAsGamepad: true,
  deadzone: 0.1, autoReconnect: true, stunServers: [], clientId: '', lastConsoleId: 'F4000AAAA1111',
  recentConsoles: [
    { serverId: 'F4000AAAA1111', name: 'Living Room', type: 'Xbox Series X', lastConnected: Date.now() - 2 * 3600e3 },
    { serverId: 'F4000CCCC3333', name: 'Old Xbox', type: 'Xbox One X', lastConnected: Date.now() - 9 * 86400e3 },
  ],
};
let signedIn = scenario !== 'signin' && scenario !== 'signin-code';
let pendingSignIn = null;
let mock = null;

const consoles = scenario === 'empty' ? [] : [
  { serverId: 'F4000AAAA1111', name: 'Living Room', type: 'Xbox Series X', powerState: 'ConnectedStandby', wirelessWarning: false, outOfHomeWarning: false },
  { serverId: 'F4000BBBB2222', name: 'Office', type: 'Xbox One S', powerState: 'Off', wirelessWarning: true, outOfHomeWarning: false },
];

const authSnapshot = () => ({ signedIn, profile: signedIn ? { name: 'Alex Rivera' } : null, canRemember: true });

const handlers = {
  'app:getState': async () => ({
    version: '0.1.0-preview', platform: 'win32', settings, auth: authSnapshot(), fullscreen: false,
    protocol: await (await fetch('/shared/protocol.json')).json(),
  }),
  'settings:update': async (patch) => { settings = { ...settings, ...patch }; return { settings, rejected: [] }; },
  'auth:signIn': async () => {
    emit('auth:device-code', { userCode: 'K7QM4XPD', verificationUri: 'https://www.microsoft.com/link', expiresIn: 900 });
    if (scenario === 'signin-code') {
      await new Promise((_, reject) => { pendingSignIn = reject; });
    }
    await delay(2200);
    signedIn = true;
    return authSnapshot();
  },
  'auth:cancel': async () => { if (pendingSignIn) pendingSignIn(Object.assign(new Error('Cancelled.'), { code: 'CANCELLED' })); return true; },
  'auth:signOut': async () => { signedIn = false; return authSnapshot(); },
  'consoles:list': async () => {
    if (scenario === 'error') throw Object.assign(new Error('Could not reach Microsoft or Xbox services.'), { code: 'NETWORK', hint: 'Check your internet connection (and any VPN, firewall or DNS filter), then try again.' });
    await delay(slow ? 900 : 200);
    return consoles;
  },
  'session:create': async () => {
    window.__sessionCreates = (window.__sessionCreates || 0) + 1;
    const step = slow ? 1100 : 350;
    emit('session:state', { step: 'requesting' });
    await delay(step);
    emit('session:state', { step: 'waking', raw: 'Provisioning' });
    await delay(step * 2);
    if (scenario === 'fail-connect') {
      throw Object.assign(new Error('The console has not registered with the streaming service.'), {
        code: 'CONSOLE_NOT_REGISTERED',
        hint: 'Leave it on the home screen for a minute. On the Xbox: Settings > Devices & connections > Remote features > enable remote features, and set the power mode to Sleep.',
      });
    }
    emit('session:state', { step: 'provisioned', raw: 'Provisioned' });
    await delay(step / 2);
    emit('session:state', { step: 'negotiating' });
    return { sessionId: 'preview-session' };
  },
  'session:sdp': async (id, offer) => {
    mock = new MockConsole({ width: 1280, height: 720 });
    window.__mock = mock;
    return mock.answer(offer);
  },
  'session:ice': async (id, wire) => mock.takeCandidates(wire),
  'session:end': async () => { if (mock) { mock.close(); mock = null; } return true; },
  'session:cancel': async () => { if (mock) { mock.close(); mock = null; } return true; },
  'window:fullscreen': async (flag) => { emit('window:fullscreen', !!flag); return !!flag; },
  'shell:open': async () => true,
  'log:dump': async () => [
    '2026-12-20T09:14:02.113Z INFO [app] XboxLink 0.1.0-preview started',
    '2026-12-20T09:14:03.402Z INFO [auth] Streaming session ready (region UKSouth).',
    '2026-12-20T09:14:09.870Z WARN [ipc] session:create: The console has not registered with the streaming service.',
  ].join('\n'),
  'clipboard:write': async (text) => { window.__clipboard = text; return true; },
};

window.xboxlink = {
  async invoke(channel, ...args) {
    await delay(slow ? 120 : 15);
    const fn = handlers[channel];
    if (!fn) return { ok: false, error: { code: 'FORBIDDEN', message: 'Unknown call.' } };
    try { return { ok: true, data: await fn(...args) }; } catch (e) {
      return { ok: false, error: { code: e.code || 'ERROR', message: e.message, hint: e.hint || '' } };
    }
  },
  on(channel, cb) {
    if (!listeners.has(channel)) listeners.set(channel, new Set());
    listeners.get(channel).add(cb);
    return () => listeners.get(channel).delete(cb);
  },
};

if (params.has('pad')) {
  const pad = {
    index: 0, id: 'Xbox Wireless Controller (STANDARD GAMEPAD Vendor: 045e Product: 0b13)', mapping: 'standard', connected: true,
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0],
  };
  window.__pad = pad;
  navigator.getGamepads = () => [pad, null, null, null];
  window.addEventListener('DOMContentLoaded', () => setTimeout(() => window.dispatchEvent(new Event('gamepadconnected')), 50));
}
