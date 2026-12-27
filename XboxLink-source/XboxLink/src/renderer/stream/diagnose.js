// Turns a WebRTC stats report into a one-line description of what is arriving, and explains a missing picture.
// Pure functions (no DOM needed except the optional element argument), so they are unit-tested.

const num = (v) => (typeof v === 'number' ? v : null);

export function summarizeRx(report, videoEl = null) {
  const byId = new Map();
  report.forEach((s) => byId.set(s.id, s));
  const out = { video: null, audio: null, dtls: '', ice: '', pair: null, element: null };
  report.forEach((s) => {
    if (s.type === 'inbound-rtp') {
      const kind = s.kind || s.mediaType;
      const codec = s.codecId ? byId.get(s.codecId) : null;
      const rec = {
        packets: s.packetsReceived || 0, bytes: s.bytesReceived || 0, lost: s.packetsLost || 0,
        frames: num(s.framesReceived), decoded: num(s.framesDecoded), key: num(s.keyFramesDecoded), dropped: num(s.framesDropped),
        pli: num(s.pliCount), nack: num(s.nackCount), width: s.frameWidth || 0, height: s.frameHeight || 0,
        decoder: s.decoderImplementation || '',
        codec: codec ? `${codec.mimeType || ''}${codec.sdpFmtpLine ? ` ${String(codec.sdpFmtpLine).slice(0, 70)}` : ''}` : '',
      };
      if (kind === 'video') out.video = rec; else if (kind === 'audio') out.audio = rec;
    } else if (s.type === 'transport') {
      out.dtls = s.dtlsState || '';
      out.ice = s.iceState || '';
      const pair = s.selectedCandidatePairId ? byId.get(s.selectedCandidatePairId) : null;
      if (pair) out.pair = { state: pair.state || '', in: pair.bytesReceived || 0, out: pair.bytesSent || 0, rttMs: num(pair.currentRoundTripTime) == null ? null : Math.round(pair.currentRoundTripTime * 1000) };
    }
  });
  if (videoEl) out.element = { ready: videoEl.readyState, paused: videoEl.paused, w: videoEl.videoWidth, h: videoEl.videoHeight };
  return out;
}

const kB = (b) => `${Math.round(b / 1024)} kB`;

export function formatRx(rx) {
  if (!rx) return 'rx: no statistics';
  const v = rx.video;
  const a = rx.audio;
  const video = v
    ? `video ${v.packets} pkts ${kB(v.bytes)} lost ${v.lost} frames ${v.frames ?? '?'}/${v.decoded ?? '?'} key ${v.key ?? '?'} pli ${v.pli ?? '?'} nack ${v.nack ?? '?'} ${v.width}x${v.height} decoder "${v.decoder}" codec ${v.codec || '?'}`
    : 'video: no inbound stream';
  const audio = a ? `audio ${a.packets} pkts ${kB(a.bytes)}` : 'audio: none';
  const pair = rx.pair ? `pair ${rx.pair.state} in ${kB(rx.pair.in)} out ${kB(rx.pair.out)} rtt ${rx.pair.rttMs ?? '?'} ms` : 'pair: none';
  const el = rx.element ? `element ready ${rx.element.ready} paused ${rx.element.paused} ${rx.element.w}x${rx.element.h}` : '';
  return `rx ${video}; ${audio}; dtls ${rx.dtls || '?'} ice ${rx.ice || '?'}; ${pair}${el ? `; ${el}` : ''}`;
}

/** What to tell the person when the connection is up but no picture appeared. */
export function explainNoVideo(rx) {
  const v = rx && rx.video;
  if (!v) {
    return {
      message: 'Connected to the console, but it did not start a video stream.',
      hint: 'The link is up and the console answered, yet no video stream was set up. Try again; if it repeats, copy the diagnostics.',
    };
  }
  if (v.packets === 0) {
    return {
      message: 'Connected to the console, but it is not sending video.',
      hint: 'The connection works, but no video reached this PC. Make sure the console is on and showing its home screen or a game, then try again. If it repeats, copy the diagnostics.',
    };
  }
  if (!v.decoded) {
    return {
      message: 'Video is reaching this PC, but it could not be decoded.',
      hint: `Update your graphics driver and try again. (${v.packets} video packets arrived, none decoded${v.decoder ? `, decoder ${v.decoder}` : ''}.)`,
    };
  }
  return {
    message: 'Video is arriving but could not be shown.',
    hint: 'Try again. If it repeats, copy the diagnostics.',
  };
}
