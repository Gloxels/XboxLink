// Thin wrapper over the preload bridge: turns { ok, data } / { ok:false, error } envelopes into
// normal promises that reject with Error objects carrying .code and .hint.
const bridge = window.xboxlink;

async function call(channel, ...args) {
  if (!bridge) throw Object.assign(new Error('The app bridge is missing.'), { code: 'NO_BRIDGE', hint: 'Start XboxLink as the desktop app.' });
  const res = await bridge.invoke(channel, ...args);
  if (res && res.ok) return res.data;
  const e = (res && res.error) || {};
  throw Object.assign(new Error(e.message || 'Request failed.'), { code: e.code || 'ERROR', hint: e.hint || '' });
}

export const api = {
  getState: () => call('app:getState'),
  updateSettings: (patch) => call('settings:update', patch),
  signIn: () => call('auth:signIn'),
  cancelSignIn: () => call('auth:cancel'),
  signOut: () => call('auth:signOut'),
  listConsoles: () => call('consoles:list'),
  createSession: (id, name, type) => call('session:create', id, name, type),
  exchangeSdp: (sessionId, sdp) => call('session:sdp', sessionId, sdp),
  exchangeIce: (sessionId, candidates) => call('session:ice', sessionId, candidates),
  endSession: () => call('session:end'),
  cancelSession: () => call('session:cancel'),
  setFullscreen: (flag) => call('window:fullscreen', flag),
  openExternal: (url) => call('shell:open', url),
  dumpLog: () => call('log:dump'),
  copy: (text) => call('clipboard:write', text),
  on: (channel, cb) => (bridge ? bridge.on(channel, cb) : () => {}),
};
