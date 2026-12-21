// Small, pure helpers for SDP and ICE candidates.

/** Restrict the video transceiver to H.264 (the only codec the console encodes). Returns true when applied. */
export function preferH264(transceiver, receiverApi = globalThis.RTCRtpReceiver) {
  try {
    const caps = receiverApi && receiverApi.getCapabilities && receiverApi.getCapabilities('video');
    if (!caps || typeof transceiver.setCodecPreferences !== 'function') return false;
    const h264 = caps.codecs.filter((c) => c.mimeType.toLowerCase() === 'video/h264');
    if (!h264.length) return false;
    const support = caps.codecs.filter((c) => /\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
    transceiver.setCodecPreferences([...h264, ...support]);
    return true;
  } catch {
    return false;
  }
}

/** Adds "b=AS:<kbps>" to the video section: a hint for the sender's maximum bitrate. 0/undefined = unchanged. */
export function addVideoBandwidth(sdp, kbps) {
  if (!kbps || kbps <= 0) return sdp;
  const out = [];
  let inVideo = false;
  let added = false;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
    if (inVideo && line.startsWith('b=')) continue;
    out.push(line);
    if (inVideo && !added && line.startsWith('c=')) {
      out.push(`b=AS:${Math.round(kbps)}`);
      added = true;
    }
  }
  return out.join('\r\n');
}

export function toWireCandidate(c, ice) {
  const text = c.candidate.startsWith('a=') ? c.candidate : `${ice.outgoingPrefix || ''}${c.candidate}`;
  const idx = c.sdpMLineIndex == null ? 0 : c.sdpMLineIndex;
  const mid = c.sdpMid == null ? '0' : c.sdpMid;
  return ice.indexesAsStrings
    ? { candidate: text, sdpMLineIndex: String(idx), sdpMid: String(mid) }
    : { candidate: text, sdpMLineIndex: idx, sdpMid: String(mid) };
}

export function endOfCandidates(ice) {
  return ice.indexesAsStrings
    ? { candidate: 'a=end-of-candidates', sdpMLineIndex: '0', sdpMid: '0' }
    : { candidate: 'a=end-of-candidates', sdpMLineIndex: 0, sdpMid: '0' };
}

/** Console candidates arrive as "a=candidate:..."; Chromium wants the bare attribute. */
export function fromWireCandidate(c) {
  let text = String(c.candidate).trim();
  if (text.startsWith('a=')) text = text.slice(2);
  return { candidate: text, sdpMid: String(c.sdpMid == null ? '0' : c.sdpMid), sdpMLineIndex: Number(c.sdpMLineIndex == null ? 0 : c.sdpMLineIndex) };
}
