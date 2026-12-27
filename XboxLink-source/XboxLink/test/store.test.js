'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore, DEFAULTS } = require('../src/main/store');
const { loadProtocol } = require('../src/main/protocol-config');

const fakeCrypto = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from(`enc:${s}`), decryptString: (b) => b.toString().slice(4) };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'xboxlink-store-'));

test('settings: defaults, validation and persistence', () => {
  const dir = tmp();
  const s = createStore({ dir, crypto: fakeCrypto });
  assert.deepEqual(s.getSettings(), { ...DEFAULTS });
  const res = s.updateSettings({ quality: '1080p', deadzone: 0.2, aspect: 'banana', nonsense: 1, maxBitrateMbps: 500 });
  assert.equal(res.settings.quality, '1080p');
  assert.equal(res.settings.deadzone, 0.2);
  assert.equal(res.settings.aspect, 'contain');
  assert.deepEqual(res.rejected.sort(), ['aspect', 'maxBitrateMbps', 'nonsense']);
  const again = createStore({ dir, crypto: fakeCrypto });
  assert.equal(again.getSettings().quality, '1080p');
});

test('secrets are encrypted on disk and unreadable as plain text', () => {
  const dir = tmp();
  const s = createStore({ dir, crypto: fakeCrypto });
  s.setSecrets({ refreshToken: 'SUPER-SECRET' });
  const raw = fs.readFileSync(path.join(dir, 'secrets.bin'), 'utf8');
  assert.ok(!raw.includes('SUPER-SECRET'));
  assert.ok(Buffer.from(raw, 'base64').toString().startsWith('enc:'));
  assert.equal(createStore({ dir, crypto: fakeCrypto }).getSecrets().refreshToken, 'SUPER-SECRET');
  s.clearSecrets();
  assert.deepEqual(createStore({ dir, crypto: fakeCrypto }).getSecrets(), {});
});

test('without OS encryption nothing secret is written to disk', () => {
  const dir = tmp();
  const s = createStore({ dir, crypto: { isEncryptionAvailable: () => false } });
  assert.equal(s.canPersistSecrets, false);
  s.setSecrets({ refreshToken: 'x' });
  assert.equal(s.getSecrets().refreshToken, 'x');
  assert.equal(fs.existsSync(path.join(dir, 'secrets.bin')), false);
});

test('recent consoles are deduplicated, newest first and capped', () => {
  const s = createStore({ dir: tmp(), crypto: fakeCrypto });
  for (let i = 0; i < 9; i++) s.rememberConsole({ serverId: `F400${i}`, name: `Console ${i}`, type: 'Xbox Series X' });
  s.rememberConsole({ serverId: 'F4003', name: 'Renamed', type: 'Xbox Series X' });
  const list = s.getSettings().recentConsoles;
  assert.equal(list.length, 6);
  assert.equal(list[0].serverId, 'F4003');
  assert.equal(list[0].name, 'Renamed');
  assert.equal(list.filter((r) => r.serverId === 'F4003').length, 1);
});

test('protocol override file is deep-merged over the shipped constants', () => {
  const dir = tmp();
  const override = path.join(dir, 'o.json');
  fs.writeFileSync(override, JSON.stringify({ play: { settings: { osName: 'android' } }, timers: { keyframeEveryMs: 2000 } }));
  const p = loadProtocol({ baseFile: path.join(__dirname, '../src/shared/protocol.json'), overrideFile: override });
  assert.equal(p.play.settings.osName, 'android');
  assert.equal(p.play.settings.sdkType, 'web', 'untouched keys survive the merge');
  assert.equal(p.timers.keyframeEveryMs, 2000);
  assert.equal(p._readme, undefined);
  fs.writeFileSync(override, '{ not json');
  const fallback = loadProtocol({ baseFile: path.join(__dirname, '../src/shared/protocol.json'), overrideFile: override });
  assert.equal(fallback.play.settings.osName, 'windows');
});
