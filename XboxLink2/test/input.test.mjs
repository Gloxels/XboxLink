import test from 'node:test';
import assert from 'node:assert/strict';
import { InputManager, applyDeadzone, KEY_BUTTONS } from '../src/renderer/stream/input.js';
import { BUTTON } from '../src/renderer/stream/packet.js';

const settings = { keyboardAsGamepad: true, deadzone: 0.1 };
const pad = (over = {}) => ({
  index: 0, id: 'Xbox Wireless Controller', mapping: 'standard', connected: true,
  buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
  axes: [0, 0, 0, 0], ...over,
});

function manager(pads = [], s = settings) {
  const sent = [];
  const m = new InputManager({ getSettings: () => s, onFrames: (f) => sent.push(f), getPads: () => pads, heartbeatMs: 100 });
  m.active = true; // exercise tick()/compose() without a DOM
  return { m, sent };
}

test('physical pad: buttons, triggers and Y-axis inversion', () => {
  const p = pad();
  p.buttons[0].pressed = true; p.buttons[0].value = 1;      // A
  p.buttons[12].pressed = true;                              // D-pad up
  p.buttons[7].value = 0.5; p.buttons[7].pressed = true;     // RT half pulled
  p.axes = [1, -1, 0, 0];                                    // stick right + up (Gamepad API: up is negative)
  const { m } = manager([p]);
  const f = m.compose();
  assert.equal(f.buttons, BUTTON.A | BUTTON.DPadUp);
  assert.equal(f.rt, 32768);
  assert.equal(f.lt, 0);
  assert.ok(f.lx > 0, 'right is positive');
  assert.ok(f.ly > 0, 'up becomes positive for the console');
});

test('dead zone removes drift and still reaches full deflection', () => {
  assert.deepEqual(applyDeadzone(0.05, 0.05, 0.1), [0, 0]);
  const [x, y] = applyDeadzone(1, 0, 0.1);
  assert.equal(x, 1);
  assert.equal(y, 0);
  const [hx] = applyDeadzone(0.55, 0, 0.1);
  assert.ok(Math.abs(hx - 0.5) < 1e-9);
});

test('keyboard emulation: buttons, triggers, sticks and normalised diagonals', () => {
  const { m } = manager([]);
  m.keys = new Set(['Enter', 'ArrowLeft', 'Equal', 'KeyW', 'KeyD']);
  const f = m.compose();
  assert.equal(f.buttons, BUTTON.A | BUTTON.DPadLeft);
  assert.equal(f.rt, 65535);
  assert.ok(f.lx > 0 && f.ly > 0);
  assert.ok(Math.hypot(f.lx, f.ly) <= 32768 * 1.001, 'diagonal must not exceed full deflection');
  m.keys = new Set(['KeyS']);
  assert.ok(m.compose().ly < 0);
});

test('keyboard emulation can be switched off', () => {
  const { m } = manager([], { keyboardAsGamepad: false, deadzone: 0.1 });
  m.keys = new Set(['Enter']);
  assert.equal(m.compose().buttons, 0);
});

test('non-standard controllers are ignored instead of being mis-mapped', () => {
  const { m } = manager([pad({ mapping: '' })]);
  assert.equal(m.pads()[0].standard, false);
  assert.equal(m.compose().buttons, 0);
});

test('frames are sent on change, then as a heartbeat, and not in between', () => {
  const { m, sent } = manager([]);
  m.tick(1000);                       // first tick always sends
  m.tick(1020);                       // unchanged, before heartbeat -> nothing
  assert.equal(sent.length, 1);
  m.keys = new Set(['Enter']);
  m.tick(1040);                       // changed -> sends immediately
  assert.equal(sent.length, 2);
  assert.equal(sent[1][0].buttons, BUTTON.A);
  m.tick(1100);                       // unchanged, 60 ms after last send -> nothing
  assert.equal(sent.length, 2);
  m.tick(1145);                       // heartbeat due
  assert.equal(sent.length, 3);
});

test('on-screen Xbox button is a timed virtual press', async () => {
  const { m, sent } = manager([]);
  m.pressVirtual(BUTTON.Nexus, 10);
  assert.equal(sent.at(-1)[0].buttons, BUTTON.Nexus);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sent.at(-1)[0].buttons, 0);
});

test('every keyboard button mapping uses a known Xbox button bit', () => {
  const valid = new Set(Object.values(BUTTON));
  for (const [code, bit] of Object.entries(KEY_BUTTONS)) assert.ok(valid.has(bit), code);
});
