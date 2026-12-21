// Turns a WebRTC stats report into the numbers the interface shows. Pure and testable.

export function isPrivateAddress(ip) {
  if (!ip) return false;
  if (ip.includes(':')) return /^(fe80|fc|fd)/i.test(ip);
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export function describePath(local, remote) {
  if (!remote) return { kind: 'unknown', label: 'Connecting' };
  if (remote.candidateType === 'relay' || (local && local.candidateType === 'relay')) return { kind: 'relay', label: 'Relayed' };
  const addr = remote.address || remote.ip;
  if (remote.candidateType === 'host' && isPrivateAddress(addr)) return { kind: 'lan', label: 'Local network' };
  return { kind: 'internet', label: 'Internet' };
}

export function classify({ rttMs, lossPct }) {
  if (rttMs == null) return 'unknown';
  const loss = lossPct || 0;
  if (rttMs < 20 && loss < 0.5) return 'excellent';
  if (rttMs < 40 && loss < 1.5) return 'good';
  if (rttMs < 80 && loss < 4) return 'fair';
  return 'poor';
}

/**
 * @param report  RTCStatsReport (anything with forEach and get)
 * @param prev    the `next` value from the previous call (or null)
 * @returns {{ stats: object, next: object }}
 */
export function summarize(report, prev) {
  let inbound = null;
  let transport = null;
  report.forEach((s) => {
    if (s.type === 'inbound-rtp' && (s.kind === 'video' || s.mediaType === 'video')) inbound = s;
    else if (s.type === 'transport' && s.selectedCandidatePairId) transport = s;
  });
  let pair = transport ? report.get(transport.selectedCandidatePairId) : null;
  if (!pair) report.forEach((s) => { if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s; });
  const local = pair ? report.get(pair.localCandidateId) : null;
  const remote = pair ? report.get(pair.remoteCandidateId) : null;

  const stats = {
    width: 0, height: 0, fps: null, bitrateKbps: null, lossPct: null, rttMs: null, jitterBufferMs: null,
    framesDecoded: 0, framesDropped: 0, hardwareDecode: null, decoder: '', path: describePath(local, remote),
  };

  const next = { t: 0, bytes: 0, frames: 0, lost: 0, received: 0, jbDelay: 0, jbCount: 0 };
  if (pair && typeof pair.currentRoundTripTime === 'number') stats.rttMs = Math.round(pair.currentRoundTripTime * 1000);

  if (inbound) {
    stats.width = inbound.frameWidth || 0;
    stats.height = inbound.frameHeight || 0;
    stats.framesDecoded = inbound.framesDecoded || 0;
    stats.framesDropped = inbound.framesDropped || 0;
    stats.decoder = inbound.decoderImplementation || '';
    if (typeof inbound.powerEfficientDecoder === 'boolean') stats.hardwareDecode = inbound.powerEfficientDecoder;

    Object.assign(next, {
      t: inbound.timestamp, bytes: inbound.bytesReceived || 0, frames: inbound.framesDecoded || 0,
      lost: inbound.packetsLost || 0, received: inbound.packetsReceived || 0,
      jbDelay: inbound.jitterBufferDelay || 0, jbCount: inbound.jitterBufferEmittedCount || 0,
    });

    if (typeof inbound.framesPerSecond === 'number') stats.fps = Math.round(inbound.framesPerSecond);
    if (prev && prev.t && inbound.timestamp > prev.t) {
      const dt = (inbound.timestamp - prev.t) / 1000;
      stats.bitrateKbps = Math.round(((next.bytes - prev.bytes) * 8) / dt / 1000);
      if (stats.fps == null) stats.fps = Math.round((next.frames - prev.frames) / dt);
      const dLost = next.lost - prev.lost;
      const dRecv = next.received - prev.received;
      if (dLost + dRecv > 0) stats.lossPct = Math.max(0, Math.round((dLost / (dLost + dRecv)) * 1000) / 10);
      const dCount = next.jbCount - prev.jbCount;
      if (dCount > 0) stats.jitterBufferMs = Math.round(((next.jbDelay - prev.jbDelay) / dCount) * 1000);
    }
  }
  stats.quality = classify(stats);
  return { stats, next };
}
