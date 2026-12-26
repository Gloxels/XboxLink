import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REPORT, BUTTON, HEADER_BYTES, GAMEPAD_FRAME_BYTES, axisToInt16, triggerToUint16, neutralFrame,
  encodeGamepadPacket, encodeClientMetadata, decodeGamepadPacket, framesEqual,
} from '../src/renderer/stream/packet.js';

test('gamepad packet has the documented size and header', () => {
  const buf = encodeGamepadPacket({ sequence: 7, timestamp: 1234.5, frames: [neutralFrame(0)] });
  assert.equal(buf.byteLength, HEADER_BYTES + 1 + GAMEPAD_FRAME_BYTES);
  assert.equal(buf.byteLength, 38);
  const v = new DataView(buf);
  assert.equal(v.getUint16(0, true), REPORT.Gamepad);
  assert.equal(v.getUint32(2, true), 7);
  assert.equal(v.getFloat64(6, true), 1234.5);
  assert.equal(v.getUint8(14), 1);
});

test('every field lands at the documented offset (little-endian)', () => {
  const frame = { index: 2, buttons: BUTTON.A | BUTTON.DPadLeft | BUTTON.RightShoulder, lx: -32768, ly: 32767, rx: 1000, ry: -1000, lt: 65535, rt: 321, physical: 0xdeadbeef, virtual: 0x01020304 };
  const buf = encodeGamepadPacket({ sequence: 1, timestamp: 0, frames: [frame] });
  const v = new DataView(buf);
  const o = 15;
  assert.equal(v.getUint8(o), 2);
  assert.equal(v.getUint16(o + 1, true), 16 | 1024 | 8192);
  assert.equal(v.getInt16(o + 3, true), -32768);
  assert.equal(v.getInt16(o + 5, true), 32767);
  assert.equal(v.getInt16(o + 7, true), 1000);
  assert.equal(v.getInt16(o + 9, true), -1000);
  assert.equal(v.getUint16(o + 11, true), 65535);
  assert.equal(v.getUint16(o + 13, true), 321);
  assert.equal(v.getUint32(o + 15, true), 0xdeadbeef);
  assert.equal(v.getUint32(o + 19, true), 0x01020304);
  // raw bytes: low byte first
  assert.deepEqual([...new Uint8Array(buf, o + 1, 2)], [(16 | 1024 | 8192) & 0xff, (16 | 1024 | 8192) >> 8]);
});

test('multiple frames and decode round-trip', () => {
  const frames = [neutralFrame(0), { ...neutralFrame(1), buttons: BUTTON.Y, lt: 40000 }];
  const buf = encodeGamepadPacket({ sequence: 99, timestamp: 5, frames });
  assert.equal(buf.byteLength, 15 + 2 * 23);
  const d = decodeGamepadPacket(buf);
  assert.equal(d.sequence, 99);
  assert.equal(d.frames.length, 2);
  assert.ok(framesEqual(d.frames[1], frames[1]));
});

test('client metadata handshake report is exactly 15 bytes', () => {
  const buf = encodeClientMetadata({ sequence: 0, timestamp: 10, maxTouchPoints: 1 });
  assert.equal(buf.byteLength, 15);
  const v = new DataView(buf);
  assert.equal(v.getUint16(0, true), REPORT.ClientMetadata);
  assert.equal(v.getUint32(2, true), 0);
  assert.equal(v.getUint8(14), 1);
});

test('axis and trigger scaling clamps and keeps the full range', () => {
  assert.equal(axisToInt16(1), 32767);
  assert.equal(axisToInt16(-1), -32768);
  assert.equal(axisToInt16(0), 0);
  assert.equal(axisToInt16(5), 32767);
  assert.equal(axisToInt16(-5), -32768);
  assert.equal(axisToInt16(NaN), 0);
  assert.equal(Object.is(axisToInt16(-0), -0) || axisToInt16(-0) === 0, true);
  assert.equal(triggerToUint16(1), 65535);
  assert.equal(triggerToUint16(0.5), 32768);
  assert.equal(triggerToUint16(-1), 0);
  assert.equal(triggerToUint16(9), 65535);
});

test('button bits are unique single bits', () => {
  const values = Object.values(BUTTON);
  assert.equal(new Set(values).size, values.length);
  for (const b of values) assert.equal(b & (b - 1), 0, `${b} must be a power of two`);
});
