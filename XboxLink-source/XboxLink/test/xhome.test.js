'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { XHomeClient, friendlyType, parseExchange, normalizeSessionPath, extractCandidates } = require('../src/main/xhome');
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

test('REGRESSION (real run): a session path without a leading slash must not be glued onto the host', async () => {
  const mock = await startMockXHome(); // default reply is "v5/sessions/home/sess1", exactly like the real service
  const urls = [];
  const auth = { getStreamingSession: async () => ({ gsToken: 'GS', baseUri: mock.baseUri }), invalidateStreaming() {} };
  const client = new XHomeClient({ http: createHttp({ fetchImpl: (u, i) => { urls.push(String(u)); return fetch(u, i); } }), auth, protocol, sleep: async () => {} });
  try {
    const session = await client.createSession('F4000AAAA');
    assert.equal(session.path, '/v5/sessions/home/sess1');
    assert.equal(session.id, 'sess1');
    await client.waitForProvisioned(session);
    await client.stop(session);
    for (const u of urls) assert.match(u, /^http:\/\/127\.0\.0\.1:\d+\//, `bad host in ${u}`);
    assert.ok(urls.some((u) => u.endsWith('/v5/sessions/home/sess1/state')));
  } finally {
    await mock.close(); // always close, so a failing test reports instead of hanging
  }
});

test('every plausible shape of the play reply leads to working follow-up requests', async () => {
  const shapes = {
    'no leading slash': () => ({ sessionPath: 'v5/sessions/home/sess1' }),
    'leading slash': () => ({ sessionPath: '/v5/sessions/home/sess1' }),
    'trailing slash': () => ({ sessionPath: 'v5/sessions/home/sess1/' }),
    'full URL': (origin) => ({ sessionPath: `${origin}/v5/sessions/home/sess1` }),
    'session id only': () => ({ sessionId: 'sess1' }),
  };
  for (const [name, playResponse] of Object.entries(shapes)) {
    const mock = await startMockXHome({ states: ['Provisioned'], playResponse });
    const auth = { getStreamingSession: async () => ({ gsToken: 'GS', baseUri: mock.baseUri }), invalidateStreaming() {} };
    const client = new XHomeClient({ http: createHttp({}), auth, protocol, sleep: async () => {} });
    try {
      const session = await client.createSession('F4000AAAA');
      await client.waitForProvisioned(session); // would throw CONSOLE_NOT_FOUND / a network error on a wrong URL
      assert.equal(session.path, '/v5/sessions/home/sess1', name);
    } finally {
      await mock.close();
    }
  }
});

test('normalizeSessionPath', () => {
  assert.equal(normalizeSessionPath('v5/sessions/home/abc'), '/v5/sessions/home/abc');
  assert.equal(normalizeSessionPath('/v5/sessions/home/abc'), '/v5/sessions/home/abc');
  assert.equal(normalizeSessionPath('//v5/sessions/home/abc//'), '/v5/sessions/home/abc');
  assert.equal(normalizeSessionPath('https://wus2.core.gssv-play-prodxhome.xboxlive.com/v5/sessions/home/abc?x=1'), '/v5/sessions/home/abc');
  assert.equal(normalizeSessionPath(''), '');
  assert.equal(normalizeSessionPath(undefined), '');
  assert.equal(normalizeSessionPath('http://'), '');
});

const CAND = 'a=candidate:1 1 UDP 2130706431 192.168.1.50 49005 typ host ';
const ONE = { candidate: CAND, messageType: 'iceCandidate', sdpMLineIndex: '0', sdpMid: '0' };

test('extractCandidates finds candidates in any plausible wrapper', () => {
  const texts = (v) => extractCandidates(v).map((c) => c.candidate);
  assert.deepEqual(texts([ONE]), [CAND]);
  assert.deepEqual(texts({ candidates: [ONE] }), [CAND]);
  assert.deepEqual(texts(parseExchange({ exchangeResponse: JSON.stringify([ONE]) })), [CAND]);
  assert.deepEqual(texts(JSON.stringify({ iceCandidates: [ONE] })), [CAND], 'a JSON string holding a wrapper');
  assert.deepEqual(texts({ exchangeResponse: JSON.stringify(JSON.stringify([ONE])) }), [CAND], 'double-encoded');
  assert.deepEqual(texts({ a: { b: [{ c: ONE }] } }), [CAND], 'deeply nested');
  assert.deepEqual(texts([CAND, 'candidate:2 1 UDP 1 10.0.0.9 5 typ host']), [CAND.trim(), 'candidate:2 1 UDP 1 10.0.0.9 5 typ host']);
  assert.deepEqual(texts(`${CAND}\r\n${CAND.replace('192.168.1.50', '192.168.1.51')}`).length, 2, 'bare lines');
  assert.deepEqual(texts([]), []);
  assert.deepEqual(texts(null), []);
  assert.deepEqual(texts({ exchangeResponse: '[]' }), []);
});

async function iceWith(iceReply, { now } = {}) {
  const mock = await startMockXHome({ states: ['Provisioned'], iceReply });
  const lines = [];
  const auth = { getStreamingSession: async () => ({ gsToken: 'GS', baseUri: mock.baseUri }), invalidateStreaming() {} };
  const client = new XHomeClient({ http: createHttp({}), auth, protocol, sleep: async () => {}, now, log: (l, s, m) => lines.push(`${l} ${m}`) });
  try {
    const session = await client.createSession('F4000AAAA');
    const result = await client.exchangeIce(session, [JSON.stringify({ candidate: 'candidate:1 1 udp 1 10.0.0.2 5000 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' })], { timeoutMs: 5000 });
    return { result, lines, seen: mock.seen };
  } finally {
    await mock.close();
  }
}

test('ICE: the console list is understood in every shape; candidates go out as { candidates: [JSON text] }', async () => {
  const shapes = {
    'array in exchangeResponse': { exchangeResponse: JSON.stringify([ONE]) },
    'wrapper object': { exchangeResponse: JSON.stringify({ candidates: [ONE] }) },
    'plain array body': [ONE],
    'unknown wrapper name': { exchangeResponse: JSON.stringify({ iceCandidates: [ONE] }) },
  };
  for (const [name, body] of Object.entries(shapes)) {
    const { result, seen } = await iceWith(() => ({ status: 200, body }));
    assert.equal(result.length, 1, name);
    assert.equal(result[0].candidate, CAND.trim(), name);
    const posted = seen.find((r) => r.method === 'POST' && r.url.endsWith('/ice')).body;
    assert.deepEqual(Object.keys(posted), ['candidates']);
    assert.equal(typeof posted.candidates[0], 'string', 'each candidate is a JSON text');
    assert.equal(JSON.parse(posted.candidates[0]).sdpMid, '0');
  }
});

test('ICE: the body key comes from protocol.json', async () => {
  const mock = await startMockXHome({ states: ['Provisioned'], iceReply: () => ({ status: 200, body: { exchangeResponse: JSON.stringify([ONE]) } }) });
  try {
    const auth = { getStreamingSession: async () => ({ gsToken: 'GS', baseUri: mock.baseUri }), invalidateStreaming() {} };
    const client = new XHomeClient({ http: createHttp({}), auth, protocol: { ...protocol, ice: { ...protocol.ice, bodyKey: 'iceCandidates' } }, sleep: async () => {} });
    const session = await client.createSession('F4000AAAA');
    await client.exchangeIce(session, ['{"candidate":"candidate:1"}']);
    assert.deepEqual(Object.keys(mock.seen.find((r) => r.method === 'POST' && r.url.endsWith('/ice')).body), ['iceCandidates']);
  } finally {
    await mock.close();
  }
});

test('ICE REGRESSION (second real run): an error from the console agent ends the step at once and is shown', async () => {
  const agentError = { exchangeResponse: null, errorDetails: { code: 'AgentCommandError', message: 'Agent : -2147024322 : class Network::PerformIceExchangeV1Command failed. : State ServerIceExchangeCommandSent' } };
  const started = Date.now();
  await assert.rejects(
    () => iceWith(() => ({ status: 200, body: agentError })),
    (e) => e.code === 'ICE_REJECTED' && /AgentCommandError/.test(e.hint) && /PerformIceExchangeV1Command/.test(e.hint) && /ICE step/.test(e.message),
  );
  assert.ok(Date.now() - started < 3000, 'did not sit out the whole wait');
});

test('a normal reply with empty errorDetails is not an error', async () => {
  const ok = { exchangeResponse: JSON.stringify([ONE]), errorDetails: { code: null, message: null } };
  const { result } = await iceWith(() => ({ status: 200, body: ok }));
  assert.equal(result.length, 1);
});

test('ICE REGRESSION (real run): 200 replies with nothing usable no longer fail the whole connection', async () => {
  let t = 0;
  const { result, lines } = await iceWith(() => ({ status: 200, body: { exchangeResponse: '[]' } }), { now: () => (t += 2500) });
  assert.deepEqual(result, [], 'returns an empty list instead of throwing ICE_TIMEOUT');
  assert.ok(lines.some((l) => /Reply to the ICE poll had nothing usable: \{"exchangeResponse":"\[\]"\}/.test(l)), 'the odd reply is logged once so it can be diagnosed');
  assert.equal(lines.filter((l) => /nothing usable/.test(l)).length, 1, 'but only once');
  assert.ok(lines.some((l) => /continuing so it can connect to ours/.test(l)));
});

test('ICE: candidates that arrive after a few empty polls are still picked up', async () => {
  const { result } = await iceWith((n) => (n < 4 ? { status: n === 1 ? 204 : 200, body: n === 1 ? undefined : { exchangeResponse: '[]' } } : { status: 200, body: { exchangeResponse: JSON.stringify([ONE]) } }));
  assert.equal(result.length, 1);
});

test('ICE: an HTTP error is still an error', async () => {
  await assert.rejects(() => iceWith(() => ({ status: 500, body: { code: 'Boom' } })), (e) => e.code === 'STREAM_SERVICE_ERROR');
});
