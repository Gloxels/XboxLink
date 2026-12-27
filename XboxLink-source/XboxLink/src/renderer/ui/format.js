// Small, pure helpers for turning data into text for the interface.

export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export function relTime(ts, now = Date.now()) {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d === 1) return 'yesterday';
  if (d < 14) return `${d} days ago`;
  return new Date(ts).toLocaleDateString();
}

/** "Xbox 360 Controller (XInput STANDARD GAMEPAD)" -> "Xbox 360 Controller" */
export function padName(id) {
  const cleaned = String(id || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s*Vendor:.*$/i, '').replace(/\s+/g, ' ').trim();
  return cleaned || 'Controller';
}

/** What the service's power state means for a person. */
export function powerInfo(powerState) {
  switch (powerState) {
    case 'On': return { label: 'On', tone: 'ok', canConnect: true };
    case 'ConnectedStandby': return { label: 'Sleeping', tone: 'ok', canConnect: true };
    case 'Off': return { label: 'Off', tone: 'bad', canConnect: false };
    case 'SystemUpdate': return { label: 'Updating', tone: 'warn', canConnect: false };
    default: return { label: 'Unknown', tone: 'warn', canConnect: true };
  }
}

export const QUALITY_LABEL = { excellent: 'Excellent', good: 'Good', fair: 'Fair', poor: 'Poor', unknown: 'Measuring' };

export function fmtMbps(kbps) {
  if (kbps == null) return '\u2014';
  return `${(kbps / 1000).toFixed(kbps >= 10000 ? 0 : 1)} Mbps`;
}

export function fmtMs(ms) {
  return ms == null ? '\u2014' : `${ms} ms`;
}

export const CONNECT_STEPS = [
  ['requesting', 'Requesting a session'],
  ['waking', 'Waking your console'],
  ['negotiating', 'Negotiating the connection'],
  ['connecting', 'Opening the video link'],
  ['video', 'Waiting for the first frame'],
];

export function initialSteps() {
  return Object.fromEntries(CONNECT_STEPS.map(([k]) => [k, 'pending']));
}

/** Marks everything before `current` done and `current` active ('streaming' finishes all). */
export function advanceSteps(steps, current) {
  const keys = CONNECT_STEPS.map(([k]) => k);
  const at = current === 'streaming' ? keys.length : keys.indexOf(current);
  if (at < 0) return steps;
  const next = { ...steps };
  keys.forEach((k, i) => { next[k] = i < at ? 'done' : i === at ? 'active' : 'pending'; });
  return next;
}
