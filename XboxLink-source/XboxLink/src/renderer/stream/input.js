// Controller input: physical gamepad (Gamepad API) + optional keyboard emulation -> one Xbox controller frame.
import { BUTTON, axisToInt16, triggerToUint16, neutralFrame, framesEqual } from './packet.js';

// Gamepad API "standard" mapping -> Xbox button bits.
const PAD_BUTTONS = [
  [0, BUTTON.A], [1, BUTTON.B], [2, BUTTON.X], [3, BUTTON.Y],
  [4, BUTTON.LeftShoulder], [5, BUTTON.RightShoulder],
  [8, BUTTON.View], [9, BUTTON.Menu], [10, BUTTON.LeftThumb], [11, BUTTON.RightThumb],
  [12, BUTTON.DPadUp], [13, BUTTON.DPadDown], [14, BUTTON.DPadLeft], [15, BUTTON.DPadRight],
  [16, BUTTON.Nexus],
];

// Keyboard layout (KeyboardEvent.code, so it follows physical keys on any layout).
export const KEY_BUTTONS = {
  Enter: BUTTON.A, Space: BUTTON.A, Backspace: BUTTON.B, KeyX: BUTTON.X, KeyY: BUTTON.Y,
  KeyN: BUTTON.Nexus, KeyV: BUTTON.View, KeyM: BUTTON.Menu,
  BracketLeft: BUTTON.LeftShoulder, BracketRight: BUTTON.RightShoulder,
  ArrowUp: BUTTON.DPadUp, ArrowDown: BUTTON.DPadDown, ArrowLeft: BUTTON.DPadLeft, ArrowRight: BUTTON.DPadRight,
  KeyF: BUTTON.LeftThumb, KeyG: BUTTON.RightThumb,
};
export const KEY_TRIGGERS = { Minus: 'lt', Equal: 'rt' };
export const KEY_STICKS = {
  KeyW: ['l', 'y', 1], KeyS: ['l', 'y', -1], KeyA: ['l', 'x', -1], KeyD: ['l', 'x', 1],
  KeyI: ['r', 'y', 1], KeyK: ['r', 'y', -1], KeyJ: ['r', 'x', -1], KeyL: ['r', 'x', 1],
};
export const KEY_LEGEND = [
  ['Left stick', 'W A S D'], ['Right stick', 'I J K L'], ['D-pad', 'Arrow keys'],
  ['A / B', 'Enter or Space / Backspace'], ['X / Y', 'X / Y'],
  ['Bumpers', '[ and ]'], ['Triggers', '\u2013 and ='], ['Stick clicks', 'F and G'],
  ['View / Menu', 'V / M'], ['Xbox button', 'N'],
];

/** Radial dead zone with rescaling, so small drift is ignored and full deflection still reaches 1. */
export function applyDeadzone(x, y, dz) {
  const mag = Math.hypot(x, y);
  if (mag <= dz || mag === 0) return [0, 0];
  const scale = Math.min(1, (mag - dz) / (1 - dz)) / mag;
  return [x * scale, y * scale];
}

const isTyping = (t) => !!(t && t.closest && t.closest('input, textarea, select, [contenteditable="true"]'));

export class InputManager {
  /**
   * @param {object} o
   * @param {() => object} o.getSettings   { keyboardAsGamepad, deadzone }
   * @param {(frames: object[]) => void} o.onFrames
   * @param {(pads: object[]) => void} [o.onPads]
   */
  constructor({ getSettings, onFrames, onPads = () => {}, pollMs = 8, heartbeatMs = 100, getPads = () => (navigator.getGamepads ? navigator.getGamepads() : []) }) {
    this.getSettings = getSettings;
    this.onFrames = onFrames;
    this.onPads = onPads;
    this.pollMs = pollMs;
    this.heartbeatMs = heartbeatMs;
    this.getPads = getPads;
    this.keys = new Set();
    this.virtual = 0;
    this.active = false;
    this._last = null;
    this._lastSentAt = 0;
  }

  pads() {
    return [...this.getPads()].filter(Boolean).map((p) => ({ index: p.index, id: p.id, standard: p.mapping === 'standard' }));
  }

  /** Listens for gamepad hot-plug even while not streaming (for the dashboard's controller status). */
  watchPads() {
    const notify = () => this.onPads(this.pads());
    window.addEventListener('gamepadconnected', notify);
    window.addEventListener('gamepaddisconnected', notify);
    notify();
  }

  start() {
    if (this.active) return;
    this.active = true;
    this._last = null;
    this._onKeyDown = (e) => this._key(e, true);
    this._onKeyUp = (e) => this._key(e, false);
    this._onBlur = () => { this.keys.clear(); };
    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    this._timer = setInterval(() => this.tick(), this.pollMs);
  }

  stop() {
    if (!this.active) return;
    this.active = false;
    clearInterval(this._timer);
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    window.removeEventListener('blur', this._onBlur);
    this.keys.clear();
    this.virtual = 0;
    // leave the console with a neutral controller
    this.onFrames([neutralFrame(0)]);
  }

  /** Press a button without a keyboard or pad - used by the on-screen Xbox button. */
  pressVirtual(bit, ms = 140) {
    this.virtual |= bit;
    this.tick();
    setTimeout(() => { this.virtual &= ~bit; this.tick(); }, ms);
  }

  _key(e, down) {
    if (!this.getSettings().keyboardAsGamepad || isTyping(e.target) || e.ctrlKey || e.altKey || e.metaKey) return;
    const known = e.code in KEY_BUTTONS || e.code in KEY_TRIGGERS || e.code in KEY_STICKS;
    if (!known) return;
    e.preventDefault();
    if (down) this.keys.add(e.code); else this.keys.delete(e.code);
  }

  _activePad() {
    return [...this.getPads()].find((p) => p && p.connected && p.mapping === 'standard') || null;
  }

  compose() {
    const { keyboardAsGamepad, deadzone } = this.getSettings();
    let buttons = this.virtual;
    let lx = 0; let ly = 0; let rx = 0; let ry = 0; let lt = 0; let rt = 0;

    const pad = this._activePad();
    if (pad) {
      for (const [i, bit] of PAD_BUTTONS) if (pad.buttons[i] && pad.buttons[i].pressed) buttons |= bit;
      lt = pad.buttons[6] ? pad.buttons[6].value : 0;
      rt = pad.buttons[7] ? pad.buttons[7].value : 0;
      [lx, ly] = applyDeadzone(pad.axes[0] || 0, pad.axes[1] || 0, deadzone);
      [rx, ry] = applyDeadzone(pad.axes[2] || 0, pad.axes[3] || 0, deadzone);
      ly = -ly; // the Gamepad API reports "up" as negative, the console expects positive
      ry = -ry;
    }

    if (keyboardAsGamepad) {
      const stick = { l: [0, 0], r: [0, 0] };
      for (const code of this.keys) {
        if (KEY_BUTTONS[code]) buttons |= KEY_BUTTONS[code];
        if (code === 'Minus') lt = 1;
        if (code === 'Equal') rt = 1;
        const s = KEY_STICKS[code];
        if (s) stick[s[0]][s[1] === 'x' ? 0 : 1] += s[2];
      }
      for (const side of ['l', 'r']) {
        const [x, y] = stick[side];
        if (x === 0 && y === 0) continue;
        const norm = Math.hypot(x, y) || 1;
        if (side === 'l') { lx = clampUnit(lx + x / norm); ly = clampUnit(ly + y / norm); }
        else { rx = clampUnit(rx + x / norm); ry = clampUnit(ry + y / norm); }
      }
    }

    return {
      index: 0, buttons,
      lx: axisToInt16(lx), ly: axisToInt16(ly), rx: axisToInt16(rx), ry: axisToInt16(ry),
      lt: triggerToUint16(lt), rt: triggerToUint16(rt), physical: 0, virtual: 0,
    };
  }

  tick(now = performance.now()) {
    if (!this.active) return;
    const frame = this.compose();
    if (!framesEqual(frame, this._last) || now - this._lastSentAt >= this.heartbeatMs) {
      this._last = frame;
      this._lastSentAt = now;
      this.onFrames([frame]);
    }
  }
}

function clampUnit(v) { return Math.max(-1, Math.min(1, v)); }
