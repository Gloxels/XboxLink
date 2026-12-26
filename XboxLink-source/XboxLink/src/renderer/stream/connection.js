// One streaming session: WebRTC peer + the four data channels + handshake + health monitoring.
// The REST side (play / SDP / ICE exchange) lives in the main process and is reached through `api`.
import { encodeGamepadPacket, encodeClientMetadata } from './packet.js';
import {
  handshakeMessage, controlAuthMessage, gamepadChangedMessage, keyframeRequestMessage,
  configMessages, dimsForQuality, installId,
} from './protocol.js';
import { preferH264, addVideoBandwidth, toWireCandidate, endOfCandidates, fromWireCandidate } from './sdp.js';
import { summarize } from './stats.js';

function failure(code, message, hint = '') {
  const e = new Error(message);
  e.code = code;
  e.hint = hint;
  return e;
}

export class StreamConnection {
  /**
   * @param {object} o
   * @param {object} o.api       { createSession, exchangeSdp, exchangeIce, endSession }
   * @param {object} o.protocol  contents of protocol.json
   * @param {object} o.settings  { quality, maxBitrateMbps, stunServers }
   * @param {HTMLVideoElement} o.video
   */
  constructor({ api, protocol, settings, video, viewport }) {
    this.api = api;
    this.protocol = protocol;
    this.settings = settings;
    this.video = video;
    this.viewport = viewport || { width: 1920, height: 1080 };
    this.listeners = new Map();
    this.channels = {};
    this.trace = [];
    this.sessionId = null;
    this.pc = null;
    this.handshakeDone = false;
    this.state = 'idle'; // idle | starting | streaming | closed
    this._seq = 0;
    this._locals = [];
    this._timers = {};
    this._prevStats = null;
    this._lastFrames = 0;
    this._lastFrameAt = 0;
    this._stalledReported = false;
    this._lastKeyframeAt = 0;
    this._stream = new MediaStream();
    this.watchdog = { nudgeMs: 4000, stallMs: 10000 }; // adjustable for tests
  }

  on(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type).add(fn);
    return () => this.listeners.get(type).delete(fn);
  }

  _emit(type, detail) {
    for (const fn of this.listeners.get(type) || []) {
      try { fn(detail); } catch (e) { console.error(e); }
    }
  }

  _log(msg) {
    this.trace.push(`${new Date().toISOString().slice(11, 23)} ${msg}`);
    if (this.trace.length > 120) this.trace.shift();
  }

  _bitrateKbps() {
    const m = Number(this.settings.maxBitrateMbps) || 0;
    return m > 0 ? m * 1000 : 0;
  }

  /** Runs the whole connection. Resolves once video is flowing; rejects with { code, message, hint }. */
  async start({ serverId, name, type }) {
    if (this.state !== 'idle') throw failure('BUSY', 'This connection was already started.');
    this.state = 'starting';
    const t = this.protocol.timers;

    try {
      const { sessionId } = await this.api.createSession(serverId, name, type); // main process emits requesting/waking
      this.sessionId = sessionId;
      this._emit('step', { step: 'negotiating' });

      const pc = new RTCPeerConnection({ iceServers: (this.settings.stunServers || []).map((urls) => ({ urls })) });
      this.pc = pc;
      this._wirePeer(pc);

      pc.addTransceiver('audio', { direction: 'sendrecv' });
      const videoT = pc.addTransceiver('video', { direction: 'recvonly' });
      const h264 = preferH264(videoT);
      this._log(`H.264 preference ${h264 ? 'applied' : 'not available - using browser default'}`);
      for (const ch of this.protocol.channels) this._openChannel(ch);

      const offer = await pc.createOffer();
      const offerSdp = addVideoBandwidth(offer.sdp, this._bitrateKbps());
      await pc.setLocalDescription({ type: 'offer', sdp: offerSdp });
      this._log('Offer created; exchanging with the console');

      const answerSdp = await this.api.exchangeSdp(sessionId, offerSdp);
      await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
      const inAnswer = (answerSdp.match(/^a=candidate:/gm) || []).length;
      this._log(`Answer applied (${inAnswer} candidate${inAnswer === 1 ? '' : 's'} inside it)`);

      const locals = await this._gatherCandidates();
      if (this._locals.length === 0) throw failure('NO_CANDIDATES', 'No network candidates were found on this PC.', 'Check that this PC has a working network connection.');
      const remote = await this.api.exchangeIce(sessionId, locals);
      const kinds = {};
      for (const c of this._locals) { const t = /typ (\w+)/.exec(c.candidate); const k = t ? t[1] : '?'; kinds[k] = (kinds[k] || 0) + 1; }
      this._log(`Sent ${this._locals.length} candidates (${Object.entries(kinds).map(([k, n]) => `${k} x${n}`).join(', ')}), received ${remote.length} from the console`);
      for (const c of remote) {
        try { await pc.addIceCandidate(fromWireCandidate(c)); } catch (e) { this._log(`Skipped a candidate: ${e.message}`); }
      }

      this._emit('step', { step: 'connecting' });
      await this._waitConnected(t.connectTimeoutMs);
      this._emit('step', { step: 'video' });
      await this._waitFirstFrame(t.firstFrameTimeoutMs);

      this.state = 'streaming';
      this._lastFrameAt = performance.now();
      this._startStats();
      this._emit('step', { step: 'streaming' });
    } catch (err) {
      await this.stop({ endSession: true });
      throw err;
    }
  }

  // ---- peer wiring -----------------------------------------------------------------------------

  _wirePeer(pc) {
    pc.onicecandidate = (e) => { if (e.candidate) this._locals.push(e.candidate); };
    pc.ontrack = (e) => {
      this._stream.addTrack(e.track);
      if (e.track.kind === 'video') {
        try { e.receiver.jitterBufferTarget = 0; } catch { /* not supported */ }
        try { e.receiver.playoutDelayHint = 0; } catch { /* not supported */ }
      }
      if (this.video.srcObject !== this._stream) this.video.srcObject = this._stream;
      this.video.play().catch(() => {});
      this._log(`Received ${e.track.kind} track`);
    };
    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      this._log(`ICE ${s}`);
      if (s === 'failed') this._fail(failure('ICE_FAILED', 'The connection to the console failed.', 'Make sure this PC and the console can reach each other (same network, or UDP allowed), then try again.'));
      if (s === 'disconnected') {
        clearTimeout(this._timers.disc);
        this._timers.disc = setTimeout(() => {
          if (pc.iceConnectionState === 'disconnected') this._fail(failure('CONNECTION_LOST', 'The connection to the console was lost.', ''));
        }, 6000);
      }
      if (s === 'connected' || s === 'completed') clearTimeout(this._timers.disc);
    };
  }

  _openChannel(ch) {
    const dc = this.pc.createDataChannel(ch.label, { protocol: ch.protocol, ordered: true });
    dc.binaryType = 'arraybuffer';
    this.channels[ch.label] = dc;
    dc.onopen = () => { this._log(`channel ${ch.label} open`); if (ch.label === 'message') this._send('message', handshakeMessage(this.protocol)); };
    dc.onclose = () => this._log(`channel ${ch.label} closed`);
    dc.onmessage = (e) => this._onMessage(ch.label, e.data);
  }

  _onMessage(label, data) {
    if (typeof data !== 'string') { this._log(`${label}: ${data.byteLength} bytes`); return; }
    let msg = null;
    try { msg = JSON.parse(data); } catch { /* keep raw */ }
    this._log(`${label}: ${msg && (msg.type || msg.message || msg.target) ? (msg.type || msg.message) + (msg.target ? ` ${msg.target}` : '') : data.slice(0, 80)}`);
    if (label === 'message' && msg && msg.type === 'HandshakeAck') this._afterHandshake();
  }

  _afterHandshake() {
    if (this.handshakeDone) return;
    this.handshakeDone = true;
    this._send('control', controlAuthMessage(this.protocol));
    this._send('control', gamepadChangedMessage(0, true));
    this._sendInput(encodeClientMetadata({ sequence: 0, timestamp: performance.now() }));
    const dims = dimsForQuality(this.settings.quality, this.viewport);
    for (const m of configMessages(this.protocol, dims, installId())) this._send('message', m);
    clearInterval(this._timers.keyframe);
    this._timers.keyframe = setInterval(() => this.requestKeyframe(true), this.protocol.timers.keyframeEveryMs);
    this._log(`Handshake complete; requested ${dims.width}x${dims.height}`);
    this._emit('handshake', { dims });
  }

  _send(label, data) {
    const dc = this.channels[label];
    if (!dc || dc.readyState !== 'open') return false;
    dc.send(data);
    return true;
  }

  _sendInput(buf) { return this._send('input', buf); }

  /** Sends controller frames. Frames are dropped until the handshake finished. */
  sendGamepad(frames) {
    if (!this.handshakeDone || this.state === 'closed') return false;
    this._seq += 1;
    return this._sendInput(encodeGamepadPacket({ sequence: this._seq, timestamp: performance.now(), frames }));
  }

  requestKeyframe(force = false) {
    const now = performance.now();
    if (!this.handshakeDone || (!force && now - this._lastKeyframeAt < 500)) return false;
    this._lastKeyframeAt = now;
    return this._send('control', keyframeRequestMessage());
  }

  // ---- waiting helpers ---------------------------------------------------------------------------

  _gatherCandidates() {
    const pc = this.pc;
    const ice = this.protocol.ice;
    const timeout = this.protocol.timers.iceGatherTimeoutMs;
    const wire = () => {
      const list = this._locals.map((c) => toWireCandidate(c, ice));
      if (ice.sendEndOfCandidates) list.push(endOfCandidates(ice));
      return list;
    };
    if (pc.iceGatheringState === 'complete') return Promise.resolve(wire());
    return new Promise((resolve) => {
      const finish = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', onChange); resolve(wire()); };
      const onChange = () => { if (pc.iceGatheringState === 'complete') finish(); };
      const timer = setTimeout(finish, timeout);
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  _waitConnected(timeoutMs) {
    const pc = this.pc;
    return new Promise((resolve, reject) => {
      if (pc.connectionState === 'connected') { resolve(); return; }
      const timer = setTimeout(() => done(failure('CONNECT_TIMEOUT', 'The console did not connect in time.',
        'Make sure the console is awake and that nothing blocks UDP between this PC and the console.')), timeoutMs);
      const onChange = () => {
        if (pc.connectionState === 'connected') done();
        else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') done(failure('ICE_FAILED', 'The connection to the console failed.', 'Try again. If it keeps failing, check your firewall and network.'));
      };
      const done = (err) => { clearTimeout(timer); pc.removeEventListener('connectionstatechange', onChange); err ? reject(err) : resolve(); };
      pc.addEventListener('connectionstatechange', onChange);
    });
  }

  _waitFirstFrame(timeoutMs) {
    const v = this.video;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => cleanup(failure('NO_VIDEO', 'Connected to the console, but no video arrived.',
        'Your PC may be unable to decode the console\u2019s H.264 video. Update your graphics driver and try again.')), timeoutMs);
      const cleanup = (err) => { clearTimeout(timer); v.removeEventListener('playing', onPlaying); err ? reject(err) : resolve(); };
      const onPlaying = () => {
        if (typeof v.requestVideoFrameCallback === 'function') v.requestVideoFrameCallback(() => cleanup());
        else cleanup();
      };
      if (v.readyState >= 3 && !v.paused && v.videoWidth > 0) onPlaying();
      else v.addEventListener('playing', onPlaying);
    });
  }

  // ---- health ----------------------------------------------------------------------------------

  _startStats() {
    clearInterval(this._timers.stats);
    this._timers.stats = setInterval(async () => {
      if (!this.pc || this.state !== 'streaming') return;
      try {
        const report = await this.pc.getStats();
        const { stats, next } = summarize(report, this._prevStats);
        this._prevStats = next;
        this.lastStats = stats;
        this._emit('stats', stats);
        this._watchdog(stats);
      } catch { /* the peer may have just closed */ }
    }, 1000);
  }

  /** WebRTC can report "connected" while the console has stopped sending frames - watch decoded frames instead. */
  _watchdog(stats) {
    const now = performance.now();
    if (stats.framesDecoded > this._lastFrames) {
      this._lastFrames = stats.framesDecoded;
      this._lastFrameAt = now;
      this._stalledReported = false;
      return;
    }
    const stallMs = now - this._lastFrameAt;
    if (stallMs > this.watchdog.nudgeMs) this.requestKeyframe(); // gentle nudge first
    if (stallMs > this.watchdog.stallMs && !this._stalledReported) {
      this._stalledReported = true;
      this._log(`Video stalled for ${Math.round(stallMs / 1000)} s`);
      this._emit('stalled', { stallMs });
    }
  }

  _fail(err) {
    if (this.state === 'closed') return;
    this._emit('failed', err);
  }

  async stop({ endSession = true } = {}) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    for (const t of Object.values(this._timers)) { clearInterval(t); clearTimeout(t); }
    for (const dc of Object.values(this.channels)) { try { dc.close(); } catch { /* ignore */ } }
    try { if (this.pc) this.pc.close(); } catch { /* ignore */ }
    this.video.srcObject = null;
    if (endSession && this.sessionId) {
      try { await this.api.endSession(this.sessionId); } catch { /* the main process also cleans up on exit */ }
    }
    this._emit('closed');
  }
}
