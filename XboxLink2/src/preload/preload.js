'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// The only bridge between the web page and the main process. It exposes a fixed list of calls and
// events, and never hands the page a token. Calls resolve to { ok, data } or { ok:false, error }
// envelopes because custom Error properties do not survive the context bridge.
const INVOKE = new Set([
  'app:getState', 'settings:update',
  'auth:signIn', 'auth:cancel', 'auth:signOut',
  'consoles:list',
  'session:create', 'session:sdp', 'session:ice', 'session:end', 'session:cancel',
  'window:fullscreen', 'shell:open', 'log:dump', 'clipboard:write',
]);
const EVENTS = new Set(['auth:device-code', 'auth:state', 'session:state', 'log:entry', 'window:fullscreen']);

contextBridge.exposeInMainWorld('xboxlink', {
  invoke(channel, ...args) {
    if (!INVOKE.has(channel)) return Promise.resolve({ ok: false, error: { code: 'FORBIDDEN', message: 'Unknown call.' } });
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, callback) {
    if (!EVENTS.has(channel)) throw new Error('Unknown event');
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
