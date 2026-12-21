// Builders for the JSON messages on the "message" and "control" data channels.
// Values come from src/shared/protocol.json (loaded by the main process and passed in as `protocol`).
// The message *shapes* are reconstructed from open-source clients - see VERIFY.md.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function uuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID();
  const b = new Uint8Array(16);
  globalThis.crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** A stable per-install id (the console expects the same client app id on every session). */
export function installId(storage = globalThis.localStorage) {
  try {
    let id = storage.getItem('xboxlink.installId');
    if (!id) { id = uuid(); storage.setItem('xboxlink.installId', id); }
    return id;
  } catch {
    return uuid();
  }
}

export function handshakeMessage(protocol) {
  return JSON.stringify({ type: 'Handshake', version: protocol.handshake.version, id: uuid(), cv: '' });
}

export function controlAuthMessage(protocol) {
  return JSON.stringify({ message: 'authorizationRequest', accessKey: protocol.handshake.controlAccessKey });
}

export function gamepadChangedMessage(gamepadIndex, wasAdded) {
  return JSON.stringify({ message: 'gamepadChanged', gamepadIndex, wasAdded });
}

export function keyframeRequestMessage() {
  return JSON.stringify({ message: 'videoKeyframeRequested', ifrRequested: true });
}

/** The size XboxLink asks the console to render for. The console decides what it really sends. */
export function dimsForQuality(quality, viewport = { width: 1920, height: 1080 }) {
  if (quality === '720p') return { width: 1280, height: 720 };
  if (quality === '1080p') return { width: 1920, height: 1080 };
  const w = clamp(Math.round(viewport.width / 16) * 16, 1280, 1920);
  return { width: w, height: Math.round((w * 9) / 16 / 2) * 2 };
}

/** The six configuration messages sent on the message channel after the handshake is acknowledged. */
export function configMessages(protocol, dims, clientAppInstallId) {
  const msg = (target, data) => JSON.stringify({ type: 'Message', content: JSON.stringify(data), id: uuid(), target, cv: '' });
  return [
    msg('/streaming/systemUi/configuration', { version: protocol.handshake.systemUiVersion, systemUis: [] }),
    msg('/streaming/properties/clientappinstallidchanged', { clientAppInstallId }),
    msg('/streaming/characteristics/orientationchanged', { orientation: 0 }),
    msg('/streaming/characteristics/touchinputenabledchanged', { touchInputEnabled: false }),
    msg('/streaming/characteristics/clientdevicecapabilities', {}),
    msg('/streaming/characteristics/dimensionschanged', {
      horizontal: dims.width, vertical: dims.height,
      preferredWidth: dims.width, preferredHeight: dims.height,
      safeAreaLeft: 0, safeAreaTop: 0, safeAreaRight: dims.width, safeAreaBottom: dims.height,
      supportsCustomResolution: true,
    }),
  ];
}
