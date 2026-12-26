import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, classify, describePath, isPrivateAddress } from '../src/renderer/stream/stats.js';

function report(entries) {
  const map = new Map(entries.map((e) => [e.id, e]));
  return { forEach: (fn) => map.forEach(fn), get: (id) => map.get(id) };
}

const base = (over = {}) => report([
  { id: 'in', type: 'inbound-rtp', kind: 'video', timestamp: 2000, bytesReceived: 1_250_000, framesDecoded: 120, framesDropped: 1, frameWidth: 1920, frameHeight: 1080, framesPerSecond: 60,
    packetsLost: 2, packetsReceived: 998, jitterBufferDelay: 3.0, jitterBufferEmittedCount: 120, powerEfficientDecoder: true, decoderImplementation: 'D3D11', ...over },
  { id: 'tr', type: 'transport', selectedCandidatePairId: 'cp' },
  { id: 'cp', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r', currentRoundTripTime: 0.012 },
  { id: 'l', type: 'local-candidate', candidateType: 'host', address: '192.168.1.10' },
  { id: 'r', type: 'remote-candidate', candidateType: 'host', address: '192.168.1.50' },
]);

test('first sample reports instantaneous values; second adds rates', () => {
  const first = summarize(base(), null);
  assert.equal(first.stats.width, 1920);
  assert.equal(first.stats.fps, 60);
  assert.equal(first.stats.rttMs, 12);
  assert.equal(first.stats.bitrateKbps, null);
  assert.equal(first.stats.hardwareDecode, true);
  assert.equal(first.stats.path.kind, 'lan');

  const second = summarize(base({ timestamp: 3000, bytesReceived: 2_250_000, framesDecoded: 180, packetsLost: 12, packetsReceived: 1990, jitterBufferDelay: 4.2, jitterBufferEmittedCount: 180 }), first.next);
  assert.equal(second.stats.bitrateKbps, 8000); // 1,000,000 bytes in 1 s
  assert.equal(second.stats.lossPct, 1); // 10 lost / 1000 total
  assert.equal(second.stats.jitterBufferMs, 20); // (4.2-3.0)/60 s -> 20 ms
  assert.equal(second.stats.quality, 'good'); // 12 ms ping but 1% loss is good, not excellent
});

test('fps falls back to the decoded-frame delta when the browser omits framesPerSecond', () => {
  const first = summarize(base({ framesPerSecond: undefined }), null);
  const second = summarize(base({ framesPerSecond: undefined, timestamp: 3000, framesDecoded: 150 }), first.next);
  assert.equal(second.stats.fps, 30);
});

test('quality classification thresholds', () => {
  assert.equal(classify({ rttMs: 10, lossPct: 0 }), 'excellent');
  assert.equal(classify({ rttMs: 30, lossPct: 1 }), 'good');
  assert.equal(classify({ rttMs: 60, lossPct: 3 }), 'fair');
  assert.equal(classify({ rttMs: 120, lossPct: 0 }), 'poor');
  assert.equal(classify({ rttMs: 10, lossPct: 9 }), 'poor');
  assert.equal(classify({ rttMs: null }), 'unknown');
});

test('connection path: LAN vs internet vs relay', () => {
  assert.equal(describePath({ candidateType: 'host' }, { candidateType: 'host', address: '10.1.2.3' }).kind, 'lan');
  assert.equal(describePath({ candidateType: 'host' }, { candidateType: 'srflx', address: '84.1.2.3' }).kind, 'internet');
  assert.equal(describePath({ candidateType: 'host' }, { candidateType: 'host', address: '2001:0:53aa:64c::1' }).kind, 'internet');
  assert.equal(describePath({ candidateType: 'relay' }, { candidateType: 'host', address: '10.1.2.3' }).kind, 'relay');
  assert.equal(describePath(null, null).kind, 'unknown');
  for (const ip of ['10.0.0.1', '172.16.5.5', '172.31.9.9', '192.168.0.9', '169.254.1.1', 'fe80::1', 'fd12::1']) assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '11.0.0.1', '2001:db8::1', '']) assert.equal(isPrivateAddress(ip), false, ip);
});
