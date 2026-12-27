// A fake console that lives inside the page: it answers a WebRTC offer, sends canvas video,
// opens the data channels and speaks the message-channel handshake.
// Used by the loopback test and by the UI preview. It proves nothing about a real Xbox.
import { fromWireCandidate } from '/stream/sdp.js';

export class MockConsole {
  constructor({ ack = true, width = 640, height = 360, label = true, video = true } = {}) {
    this.ack = ack;
    this.sendVideo = video;
    this.pc = new RTCPeerConnection();
    this.channels = {};
    this.opened = []; // [label, protocol, ordered] in arrival order
    this.got = { message: [], control: [], input: [], chat: [] };
    this.cands = [];
    this.pc.onicecandidate = (e) => { if (e.candidate) this.cands.push(e.candidate); };
    this.pc.ondatachannel = (e) => {
      const dc = e.channel;
      dc.binaryType = 'arraybuffer';
      this.channels[dc.label] = dc;
      this.opened.push([dc.label, dc.protocol, dc.ordered]);
      dc.onmessage = (m) => {
        this.got[dc.label].push(m.data);
        if (dc.label === 'message' && typeof m.data === 'string' && this.ack) {
          const msg = JSON.parse(m.data);
          if (msg.type === 'Handshake') dc.send(JSON.stringify({ type: 'HandshakeAck', version: msg.version, id: msg.id, cv: '' }));
        }
      };
    };
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');
    this.drawing = true;
    this.label = label;
    let n = 0;
    this.timer = setInterval(() => { if (this.drawing) this.drawScene(++n); }, 33);
  }

  drawScene(n) {
    const { width: w, height: h } = this.canvas;
    const c = this.ctx;
    const sky = c.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, '#2a1f5c'); sky.addColorStop(0.55, '#c0568a'); sky.addColorStop(1, '#f3a65a');
    c.fillStyle = sky; c.fillRect(0, 0, w, h);
    c.fillStyle = 'rgba(255,240,200,.9)';
    c.beginPath(); c.arc(w * 0.7, h * 0.42, h * 0.11, 0, Math.PI * 2); c.fill();
    for (let layer = 0; layer < 3; layer++) {
      c.fillStyle = ['#3b2a63', '#2a1e4a', '#171230'][layer];
      c.beginPath(); c.moveTo(0, h);
      for (let x = 0; x <= w; x += 8) c.lineTo(x, h * (0.66 + layer * 0.08) - Math.sin((x + n * (1 + layer)) / (60 + layer * 30)) * (14 + layer * 8));
      c.lineTo(w, h); c.closePath(); c.fill();
    }
    if (this.label) {
      c.fillStyle = 'rgba(255,255,255,.85)';
      c.font = `${Math.round(h / 28)}px sans-serif`;
      c.fillText('Mock console video (not a real Xbox)', w * 0.03, h * 0.07);
    }
  }

  async answer(offerSdp) {
    await this.pc.setRemoteDescription({ type: 'offer', sdp: offerSdp });
    const track = this.canvas.captureStream(30).getVideoTracks()[0];
    for (const t of this.pc.getTransceivers()) {
      if (t.receiver.track.kind === 'video') { t.direction = 'sendonly'; if (this.sendVideo) await t.sender.replaceTrack(track); }
    }
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    return answer.sdp;
  }

  async takeCandidates(wire) {
    for (const item of wire) {
      const c = typeof item === 'string' ? JSON.parse(item) : item; // candidates are sent as JSON texts
      if (/end-of-candidates/.test(c.candidate)) continue;
      await this.pc.addIceCandidate(fromWireCandidate(c));
    }
    if (this.pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        const f = () => { if (this.pc.iceGatheringState === 'complete') { this.pc.removeEventListener('icegatheringstatechange', f); resolve(); } };
        this.pc.addEventListener('icegatheringstatechange', f);
        setTimeout(resolve, 3000);
      });
    }
    return this.cands.map((c) => ({ candidate: `a=${c.candidate}`, sdpMLineIndex: String(c.sdpMLineIndex), sdpMid: String(c.sdpMid) }));
  }

  close() { clearInterval(this.timer); try { this.pc.close(); } catch { /* already closed */ } }
}
