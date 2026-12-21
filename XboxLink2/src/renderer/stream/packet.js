// Binary input reports for the "input" data channel (little-endian), as documented by community clients:
//   u16 reportType | u32 sequence | f64 timestamp(ms) | then, for gamepad reports,
//   u8 frameCount followed by 23 bytes per controller:
//   u8 index | u16 buttons | i16 LX LY RX RY | u16 LT RT | u32 physicalPhysicality | u32 virtualPhysicality
// A 15-byte ClientMetadata report (header + u8 maxTouchPoints) must be sent once the channel opens.
// See VERIFY.md - the layout is confirmed by a second implementation's README but was not tested on a console here.

export const REPORT = Object.freeze({
  Metadata: 1, Gamepad: 2, Pointer: 4, ClientMetadata: 8, ServerMetadata: 16, Mouse: 32, Keyboard: 64, Vibration: 128,
});

export const BUTTON = Object.freeze({
  Nexus: 2, Menu: 4, View: 8, A: 16, B: 32, X: 64, Y: 128,
  DPadUp: 256, DPadDown: 512, DPadLeft: 1024, DPadRight: 2048,
  LeftShoulder: 4096, RightShoulder: 8192, LeftThumb: 16384, RightThumb: 32768,
});

export const HEADER_BYTES = 14;
export const GAMEPAD_FRAME_BYTES = 23;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** -1..1 -> int16 (the Gamepad API's "up is negative" Y must be negated by the caller). */
export function axisToInt16(v) {
  const x = clamp(Number(v) || 0, -1, 1);
  return x < 0 ? Math.round(x * 32768) : Math.round(x * 32767);
}

/** 0..1 -> uint16 */
export function triggerToUint16(v) {
  return Math.round(clamp(Number(v) || 0, 0, 1) * 65535);
}

export function neutralFrame(index = 0) {
  return { index, buttons: 0, lx: 0, ly: 0, rx: 0, ry: 0, lt: 0, rt: 0, physical: 0, virtual: 0 };
}

export function framesEqual(a, b) {
  if (!a || !b) return false;
  return a.index === b.index && a.buttons === b.buttons && a.lx === b.lx && a.ly === b.ly
    && a.rx === b.rx && a.ry === b.ry && a.lt === b.lt && a.rt === b.rt
    && a.physical === b.physical && a.virtual === b.virtual;
}

export function encodeGamepadPacket({ sequence, timestamp, frames }) {
  const buf = new ArrayBuffer(HEADER_BYTES + 1 + frames.length * GAMEPAD_FRAME_BYTES);
  const v = new DataView(buf);
  v.setUint16(0, REPORT.Gamepad, true);
  v.setUint32(2, sequence >>> 0, true);
  v.setFloat64(6, timestamp, true);
  v.setUint8(14, frames.length);
  let o = 15;
  for (const f of frames) {
    v.setUint8(o, f.index);
    v.setUint16(o + 1, f.buttons, true);
    v.setInt16(o + 3, f.lx, true);
    v.setInt16(o + 5, f.ly, true);
    v.setInt16(o + 7, f.rx, true);
    v.setInt16(o + 9, f.ry, true);
    v.setUint16(o + 11, f.lt, true);
    v.setUint16(o + 13, f.rt, true);
    v.setUint32(o + 15, f.physical >>> 0, true);
    v.setUint32(o + 19, f.virtual >>> 0, true);
    o += GAMEPAD_FRAME_BYTES;
  }
  return buf;
}

export function encodeClientMetadata({ sequence = 0, timestamp, maxTouchPoints = 1 }) {
  const buf = new ArrayBuffer(HEADER_BYTES + 1);
  const v = new DataView(buf);
  v.setUint16(0, REPORT.ClientMetadata, true);
  v.setUint32(2, sequence >>> 0, true);
  v.setFloat64(6, timestamp, true);
  v.setUint8(14, maxTouchPoints);
  return buf;
}

/** Inverse of encodeGamepadPacket - used by tests and the diagnostics view. */
export function decodeGamepadPacket(buf) {
  const v = new DataView(buf);
  const count = v.getUint8(14);
  const frames = [];
  let o = 15;
  for (let i = 0; i < count; i++) {
    frames.push({
      index: v.getUint8(o), buttons: v.getUint16(o + 1, true),
      lx: v.getInt16(o + 3, true), ly: v.getInt16(o + 5, true), rx: v.getInt16(o + 7, true), ry: v.getInt16(o + 9, true),
      lt: v.getUint16(o + 11, true), rt: v.getUint16(o + 13, true),
      physical: v.getUint32(o + 15, true), virtual: v.getUint32(o + 19, true),
    });
    o += GAMEPAD_FRAME_BYTES;
  }
  return { reportType: v.getUint16(0, true), sequence: v.getUint32(2, true), timestamp: v.getFloat64(6, true), frames };
}
