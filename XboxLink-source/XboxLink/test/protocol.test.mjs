import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { handshakeMessage, controlAuthMessage, gamepadChangedMessage, keyframeRequestMessage, configMessages, dimsForQuality, installId, uuid } from '../src/renderer/stream/protocol.js';

const protocol = JSON.parse(readFileSync(new URL('../src/shared/protocol.json', import.meta.url)));

test('channels are declared in the documented order with their protocol strings', () => {
  assert.deepEqual(protocol.channels.map((c) => c.label), ['chat', 'control', 'input', 'message']);
  assert.deepEqual(protocol.channels.map((c) => c.protocol), ['chatV1', 'controlV1', '1.0', 'messageV1']);
});

test('handshake and control messages keep the reference key order', () => {
  const h = handshakeMessage(protocol);
  assert.deepEqual(Object.keys(JSON.parse(h)), ['type', 'version', 'id', 'cv']);
  assert.equal(JSON.parse(h).type, 'Handshake');
  assert.equal(JSON.parse(h).version, 'messageV1');
  assert.match(JSON.parse(h).id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(controlAuthMessage(protocol), '{"message":"authorizationRequest","accessKey":"4BDB3609-C1F1-4195-9B37-FEFF45DA8B8E"}');
  assert.equal(gamepadChangedMessage(0, true), '{"message":"gamepadChanged","gamepadIndex":0,"wasAdded":true}');
  assert.equal(JSON.parse(keyframeRequestMessage()).message, 'videoKeyframeRequested');
});

test('six configuration messages, with a stringified content payload', () => {
  const msgs = configMessages(protocol, { width: 1280, height: 720 }, 'install-1').map((m) => JSON.parse(m));
  assert.equal(msgs.length, 6);
  assert.deepEqual(msgs.map((m) => m.target), [
    '/streaming/systemUi/configuration', '/streaming/properties/clientappinstallidchanged',
    '/streaming/characteristics/orientationchanged', '/streaming/characteristics/touchinputenabledchanged',
    '/streaming/characteristics/clientdevicecapabilities', '/streaming/characteristics/dimensionschanged',
  ]);
  for (const m of msgs) {
    assert.equal(m.type, 'Message');
    assert.equal(typeof m.content, 'string');
    assert.deepEqual(Object.keys(m), ['type', 'content', 'id', 'target', 'cv']);
  }
  assert.equal(JSON.parse(msgs[1].content).clientAppInstallId, 'install-1');
  const dims = JSON.parse(msgs[5].content);
  assert.equal(dims.horizontal, 1280);
  assert.equal(dims.vertical, 720);
  assert.equal(dims.safeAreaRight, 1280);
});

test('quality presets map to sizes; auto follows the window within 720p-1080p', () => {
  assert.deepEqual(dimsForQuality('720p'), { width: 1280, height: 720 });
  assert.deepEqual(dimsForQuality('1080p'), { width: 1920, height: 1080 });
  assert.deepEqual(dimsForQuality('auto', { width: 3840, height: 2160 }), { width: 1920, height: 1080 });
  assert.deepEqual(dimsForQuality('auto', { width: 800, height: 600 }), { width: 1280, height: 720 });
  const mid = dimsForQuality('auto', { width: 1600, height: 900 });
  assert.equal(mid.width, 1600);
  assert.equal(mid.height, 900);
});

test('install id is stable across calls and uuid() is unique', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const a = installId(storage);
  assert.equal(installId(storage), a);
  assert.notEqual(uuid(), uuid());
});
