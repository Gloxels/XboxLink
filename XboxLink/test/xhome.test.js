'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { XHomeClient, friendlyType, parseExchange } = require('../src/main/xhome');
const { createHttp } = require('../src/main/http');
const protocol = require('../src/shared/protocol.json');

const { startMockXHome } = require('../testlib/mock-xhome');

async function withMock(fn) {
  const mock = await startMockXHome();
  const auth = { getStreamingSession: async () => ({ gsToken: 'GSTOKEN', baseUri: mock.baseUri }), invalidateStreaming() { this.invalidated = true; } };
  const client = new XHomeClient({ http: createHttp({}), auth, protocol, sleep: async () => {} });
  try { await fn({ client, seen: mock.seen, auth, counters: mock.counters }); } finally { await mock.close(); }
}

test('console list is normalised and sent with the streaming token', async () => {
  await withMock(async ({ client, seen }) => {
    const list = await client.listConsoles();
    assert.deepEqual(list.map((c) => [c.serverId, c.name, c.type, c.powerState]), [
      ['F4000AAAA', 'Living Room', 'Xbox Series X', 'ConnectedStandby'],
      ['F4000BBBB', 'Office', 'Xbox One S', 'Off'],
    ]);
    assert.equal(seen[0].auth, 'Bearer GSTOKEN');
    assert.equal(seen[0].client, 'XboxComBrowser');
  });
});

test('full session flow: play, provisioning, SDP, ICE, keepalive, stop', async () => {
  await withMock(async ({ client, seen }) => {
    const session = await client.createSession('F4000AAAA', { locale: 'en-GB' });
    assert.equal(session.id, 'sess1');
    const play = seen.find((r) => r.url === '/v5/sessions/home/play');
    assert.equal(play.body.serverId, 'F4000AAAA');
    assert.equal(play.body.settings.locale, 'en-GB');
    assert.equal(play.body.settings.sdkType, 'web');
    assert.equal(typeof play.body.settings.timezoneOffsetMinutes, 'number');

    const states = [];
    await client.waitForProvisioned(session, { onState: (s) => states.push(s) });
    assert.deepEqual(states, ['Provisioning', 'WaitingForServerToRegister', 'Provisioned']);

    const cfg = await client.getConfiguration(session);
    assert.equal(cfg.keepAliveSeconds, 30);

    const answer = await client.exchangeSdp(session, 'v=0\r\nOFFER');
    assert.equal(answer, 'v=0\r\nANSWER');
    const sdpPost = seen.find((r) => r.method === 'POST' && r.url.endsWith('/sdp'));
    assert.equal(sdpPost.body.messageType, 'offer');
    assert.equal(sdpPost.body.sdp, 'v=0\r\nOFFER');
    assert.equal(sdpPost.body.configuration.input.maxVersion, 8);

    const remote = await client.exchangeIce(session, [{ candidate: 'a=candidate:1', sdpMLineIndex: '0', sdpMid: '0' }]);
    assert.equal(remote.length, 1, 'the end-of-candidates marker is dropped');
    assert.match(remote[0].candidate, /192\.168\.1\.50/);
    assert.equal(remote[0].sdpMLineIndex, 0);
    assert.deepEqual(seen.find((r) => r.method === 'POST' && r.url.endsWith('/ice')).body.candidates.length, 1);

    const ka = await client.keepalive(session);
    assert.deepEqual(ka, { ok: false, expected: true }, 'post-setup keepalive rejection is expected, not an error');

    await client.stop(session);
    assert.ok(seen.some((r) => r.method === 'DELETE' && r.url === '/v5/sessions/home/sess1'));
  });
});

test('401 from the service invalidates the cached streaming token', async () => {
  const server = http.createServer((req, res) => { res.writeHead(401); res.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const auth = { getStreamingSession: async () => ({ gsToken: 'x', baseUri: `http://127.0.0.1:${server.address().port}` }), invalidateStreaming() { this.invalidated = true; } };
  const client = new XHomeClient({ http: createHttp({}), auth, protocol, sleep: async () => {} });
  await assert.rejects(() => client.listConsoles(), (e) => e.code === 'STREAM_AUTH');
  assert.equal(auth.invalidated, true);
  server.close();
});

test('a console that never registers produces the wake-up guidance', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ state: 'WaitingForServerToRegister' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUri = `http://127.0.0.1:${server.address().port}`;
  let t = 0;
  const client = new XHomeClient({
    http: createHttp({}), protocol, sleep: async () => {}, now: () => (t += 40000),
    auth: { getStreamingSession: async () => ({ gsToken: 'x', baseUri }), invalidateStreaming() {} },
  });
  await assert.rejects(
    () => client.waitForProvisioned({ baseUri, path: '/v5/sessions/home/s' }, { timeoutMs: 90000 }),
    (e) => e.code === 'CONSOLE_NOT_REGISTERED' && /Sleep/.test(e.hint) && /wns\.windows\.com/.test(e.hint),
  );
  server.close();
});

test('helpers: console type names and exchange parsing', () => {
  assert.equal(friendlyType('XboxSeriesX'), 'Xbox Series X');
  assert.equal(friendlyType('XboxOneX'), 'Xbox One X');
  assert.equal(friendlyType(''), 'Xbox');
  assert.deepEqual(parseExchange({ exchangeResponse: '{"sdp":"a"}' }), { sdp: 'a' });
  assert.deepEqual(parseExchange({ sdp: 'b' }), { sdp: 'b' });
  assert.equal(parseExchange({ exchangeResponse: 'not json' }), null);
  assert.equal(parseExchange(undefined), null);
});
