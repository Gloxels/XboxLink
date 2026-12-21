'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = Object.freeze({
  quality: 'auto',            // 'auto' | '720p' | '1080p'  (a request - the console decides what it really sends)
  maxBitrateMbps: 0,          // 0 = no hint
  aspect: 'contain',          // 'contain' | 'cover' | 'fill'
  showStats: true,
  autoHideControls: true,
  keyboardAsGamepad: true,
  deadzone: 0.1,
  autoReconnect: true,
  stunServers: ['stun:stun.l.google.com:19302'],
  clientId: '',               // optional: your own Azure app (public client) id
  recentConsoles: [],         // [{ serverId, name, type, lastConnected }]
  lastConsoleId: '',
});

const isBool = (v) => typeof v === 'boolean';
const isRecent = (r) => r && typeof r.serverId === 'string' && r.serverId.length <= 64
  && typeof r.name === 'string' && r.name.length <= 80
  && typeof r.type === 'string' && r.type.length <= 40
  && typeof r.lastConnected === 'number';

const VALIDATORS = {
  quality: (v) => ['auto', '720p', '1080p'].includes(v),
  maxBitrateMbps: (v) => Number.isFinite(v) && v >= 0 && v <= 100,
  aspect: (v) => ['contain', 'cover', 'fill'].includes(v),
  showStats: isBool,
  autoHideControls: isBool,
  keyboardAsGamepad: isBool,
  autoReconnect: isBool,
  deadzone: (v) => Number.isFinite(v) && v >= 0 && v <= 0.5,
  stunServers: (v) => Array.isArray(v) && v.length <= 4 && v.every((s) => typeof s === 'string' && /^stuns?:[\w.\-:[\]]+$/i.test(s)),
  clientId: (v) => typeof v === 'string' && (v === '' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)),
  recentConsoles: (v) => Array.isArray(v) && v.length <= 8 && v.every(isRecent),
  lastConsoleId: (v) => typeof v === 'string' && v.length <= 64,
};

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
}

/**
 * Local settings (plain JSON) and secrets (OS-encrypted with Electron's safeStorage, i.e. Windows DPAPI).
 * `crypto` is injected so the store can be unit-tested without Electron.
 * If the OS cannot encrypt, secrets stay in memory only - the person signs in again next launch.
 */
function createStore({ dir, crypto, log = () => {} }) {
  const settingsFile = path.join(dir, 'settings.json');
  const secretsFile = path.join(dir, 'secrets.bin');
  const canEncrypt = !!(crypto && crypto.isEncryptionAvailable && crypto.isEncryptionAvailable());

  let settings = { ...DEFAULTS, ...pickValid(readJson(settingsFile) || {}) };
  let secrets = loadSecrets();

  function pickValid(obj) {
    const out = {};
    for (const [k, validate] of Object.entries(VALIDATORS)) {
      if (k in obj && validate(obj[k])) out[k] = obj[k];
    }
    return out;
  }

  function loadSecrets() {
    if (!canEncrypt) return {};
    try {
      const raw = fs.readFileSync(secretsFile, 'utf8');
      return JSON.parse(crypto.decryptString(Buffer.from(raw, 'base64')));
    } catch {
      return {};
    }
  }

  function persistSettings() {
    try { writeAtomic(settingsFile, JSON.stringify(settings, null, 2)); }
    catch (e) { log('warn', 'store', `Could not save settings: ${e.message}`); }
  }

  return {
    canPersistSecrets: canEncrypt,
    getSettings: () => ({ ...settings }),
    /** Applies valid keys, returns the settings plus the names of any rejected keys. */
    updateSettings(patch) {
      const rejected = [];
      const next = { ...settings };
      for (const [k, v] of Object.entries(patch || {})) {
        if (VALIDATORS[k] && VALIDATORS[k](v)) next[k] = v;
        else rejected.push(k);
      }
      settings = next;
      persistSettings();
      return { settings: { ...settings }, rejected };
    },
    rememberConsole(c) {
      const entry = { serverId: String(c.serverId), name: String(c.name || 'Xbox').slice(0, 80), type: String(c.type || '').slice(0, 40), lastConnected: Date.now() };
      const list = [entry, ...settings.recentConsoles.filter((r) => r.serverId !== entry.serverId)].slice(0, 6);
      settings = { ...settings, recentConsoles: list, lastConsoleId: entry.serverId };
      persistSettings();
    },
    getSecrets: () => ({ ...secrets }),
    setSecrets(next) {
      secrets = { ...secrets, ...next };
      if (!canEncrypt) return;
      try { writeAtomic(secretsFile, crypto.encryptString(JSON.stringify(secrets)).toString('base64')); }
      catch (e) { log('warn', 'store', `Could not save sign-in: ${e.message}`); }
    },
    clearSecrets() {
      secrets = {};
      try { fs.rmSync(secretsFile, { force: true }); } catch { /* already gone */ }
    },
  };
}

module.exports = { createStore, DEFAULTS, VALIDATORS };
