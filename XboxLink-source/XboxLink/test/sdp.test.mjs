import test from 'node:test';
import assert from 'node:assert/strict';
import { addVideoBandwidth, preferH264, toWireCandidate, endOfCandidates, fromWireCandidate } from '../src/renderer/stream/sdp.js';

const OFFER = ['v=0', 'o=- 1 2 IN IP4 127.0.0.1', 's=-', 't=0 0',
  'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'c=IN IP4 0.0.0.0', 'a=sendrecv',
  'm=video 9 UDP/TLS/RTP/SAVPF 102', 'c=IN IP4 0.0.0.0', 'b=AS:99999', 'a=recvonly',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0', ''].join('\r\n');

test('bandwidth hint is added to the video section only, replacing any old value', () => {
  const out = addVideoBandwidth(OFFER, 15000);
  const lines = out.split('\r\n');
  const v = lines.indexOf('m=video 9 UDP/TLS/RTP/SAVPF 102');
  assert.equal(lines[v + 1], 'c=IN IP4 0.0.0.0');
  assert.equal(lines[v + 2], 'b=AS:15000');
  assert.equal(lines.filter((l) => l.startsWith('b=')).length, 1);
  assert.ok(!out.includes('99999'));
  assert.ok(out.endsWith('\r\n'));
});

test('no hint leaves the SDP untouched', () => {
  assert.equal(addVideoBandwidth(OFFER, 0), OFFER);
  assert.equal(addVideoBandwidth(OFFER, undefined), OFFER);
});

test('H.264 preference degrades gracefully when the browser API is missing', () => {
  assert.equal(preferH264({}, undefined), false);
  assert.equal(preferH264({ setCodecPreferences() {} }, { getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP8' }] }) }), false);
  let applied;
  const ok = preferH264({ setCodecPreferences: (c) => { applied = c; } }, {
    getCapabilities: () => ({ codecs: [{ mimeType: 'video/VP8' }, { mimeType: 'video/H264', sdpFmtpLine: 'a' }, { mimeType: 'video/rtx' }, { mimeType: 'video/AV1' }] }),
  });
  assert.equal(ok, true);
  assert.deepEqual(applied.map((c) => c.mimeType), ['video/H264', 'video/rtx']);
});

test('candidates carry messageType and keep the alphabetical key order the console uses', () => {
  const ice = { outgoingPrefix: 'a=', messageType: 'iceCandidate', indexesAsStrings: true };
  const c = toWireCandidate({ candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 }, ice);
  assert.deepEqual(Object.keys(c), ['candidate', 'messageType', 'sdpMLineIndex', 'sdpMid']);
  assert.equal(c.messageType, 'iceCandidate');
  assert.deepEqual(endOfCandidates(ice), { candidate: 'a=end-of-candidates', messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' });
  assert.equal(JSON.stringify(endOfCandidates(ice)), '{"candidate":"a=end-of-candidates","messageType":"iceCandidate","sdpMLineIndex":"0","sdpMid":"0"}');
  // switching it off in protocol.json removes the field again
  assert.equal('messageType' in toWireCandidate({ candidate: 'candidate:1' }, { ...ice, messageType: '' }), false);
});

test('candidates are converted to and from the console wire format', () => {
  const ice = { outgoingPrefix: 'a=', indexesAsStrings: true };
  assert.deepEqual(toWireCandidate({ candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 }, ice),
    { candidate: 'a=candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMLineIndex: '0', sdpMid: '0' });
  assert.equal(toWireCandidate({ candidate: 'a=candidate:x' }, ice).candidate, 'a=candidate:x', 'no double prefix');
  assert.deepEqual(endOfCandidates(ice), { candidate: 'a=end-of-candidates', sdpMLineIndex: '0', sdpMid: '0' });
  assert.deepEqual(toWireCandidate({ candidate: 'candidate:1', sdpMid: 'audio', sdpMLineIndex: 1 }, { outgoingPrefix: '', indexesAsStrings: false }),
    { candidate: 'candidate:1', sdpMLineIndex: 1, sdpMid: 'audio' });
  assert.deepEqual(fromWireCandidate({ candidate: 'a=candidate:1 1 UDP 2130706431 192.168.1.50 49005 typ host ', sdpMLineIndex: '0', sdpMid: '0' }),
    { candidate: 'candidate:1 1 UDP 2130706431 192.168.1.50 49005 typ host', sdpMid: '0', sdpMLineIndex: 0 });
});
