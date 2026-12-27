import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRx, formatRx, explainNoVideo } from '../src/renderer/stream/diagnose.js';

function report(entries) {
  const map = new Map(entries.map((e) => [e.id, e]));
  return { forEach: (fn) => map.forEach(fn), get: (id) => map.get(id) };
}
const base = (video = {}, audio = {}) => report([
  { id: 'v', type: 'inbound-rtp', kind: 'video', packetsReceived: 1200, bytesReceived: 1_500_000, packetsLost: 3, framesReceived: 90, framesDecoded: 88, keyFramesDecoded: 2, framesDropped: 1, pliCount: 2, nackCount: 4, frameWidth: 1280, frameHeight: 720, decoderImplementation: 'D3D11VideoDecoder', codecId: 'c', ...video },
  { id: 'a', type: 'inbound-rtp', kind: 'audio', packetsReceived: 400, bytesReceived: 40_000, ...audio },
  { id: 'c', type: 'codec', mimeType: 'video/H264', sdpFmtpLine: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f' },
  { id: 't', type: 'transport', dtlsState: 'connected', iceState: 'connected', selectedCandidatePairId: 'p' },
  { id: 'p', type: 'candidate-pair', state: 'succeeded', bytesReceived: 2_000_000, bytesSent: 50_000, currentRoundTripTime: 0.004 },
]);

test('summarizeRx reads video, audio, transport and pair numbers', () => {
  const rx = summarizeRx(base(), { readyState: 4, paused: false, videoWidth: 1280, videoHeight: 720 });
  assert.equal(rx.video.packets, 1200);
  assert.equal(rx.video.decoded, 88);
  assert.equal(rx.video.codec, 'video/H264 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f');
  assert.equal(rx.audio.packets, 400);
  assert.equal(rx.dtls, 'connected');
  assert.deepEqual(rx.pair, { state: 'succeeded', in: 2_000_000, out: 50_000, rttMs: 4 });
  assert.deepEqual(rx.element, { ready: 4, paused: false, w: 1280, h: 720 });
});

test('formatRx gives one readable line, and copes with a missing video stream', () => {
  const line = formatRx(summarizeRx(base()));
  assert.match(line, /^rx video 1200 pkts 1465 kB lost 3 frames 90\/88 key 2 pli 2 nack 4 1280x720 decoder "D3D11VideoDecoder"/);
  assert.match(line, /audio 400 pkts/);
  assert.match(line, /dtls connected ice connected; pair succeeded/);
  const none = formatRx(summarizeRx(report([{ id: 't', type: 'transport', dtlsState: 'connected', iceState: 'checking' }])));
  assert.match(none, /video: no inbound stream; audio: none; dtls connected ice checking; pair: none/);
  assert.equal(formatRx(null), 'rx: no statistics');
});

test('explainNoVideo separates "console sends nothing", "cannot decode" and "no stream"', () => {
  const noStream = explainNoVideo(summarizeRx(report([])));
  assert.match(noStream.message, /did not start a video stream/);
  const silent = explainNoVideo(summarizeRx(base({ packetsReceived: 0, framesDecoded: 0, framesReceived: 0 })));
  assert.match(silent.message, /not sending video/);
  assert.match(silent.hint, /home screen or a game/);
  const undecoded = explainNoVideo(summarizeRx(base({ packetsReceived: 800, framesDecoded: 0, decoderImplementation: 'ExternalDecoder' })));
  assert.match(undecoded.message, /could not be decoded/);
  assert.match(undecoded.hint, /graphics driver/);
  assert.match(undecoded.hint, /800 video packets/);
  assert.match(undecoded.hint, /ExternalDecoder/);
  assert.match(explainNoVideo(summarizeRx(base())).message, /could not be shown/);
});
