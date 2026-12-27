'use strict';
// A local stand-in for the Xbox streaming service that follows the flow documented by community clients.
const http = require('node:http');

/**
 * @param {object} [opts]
 * @param {string[]} [opts.states]        state sequence returned by successive /state polls
 * @param {Function} [opts.iceReply]     (pollNumber) => { status, body } to script the GET /ice replies
 * @param {object|Function} [opts.playResponse]  body of the play reply; default mirrors the real service
 *   (observed in a real run: a session path WITHOUT a leading slash, HTTP 202)
 */
async function startMockXHome({ states = ['Provisioning', 'WaitingForServerToRegister', 'Provisioned'], playResponse, iceReply } = {}) {
  const seen = [];
  const counters = {};
  const hit = (k) => (counters[k] = (counters[k] || 0) + 1);

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : undefined;
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, client: req.headers['x-gssv-client'], body });
      const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
      const base = '/v5/sessions/home/sess1';

      if (req.method === 'GET' && req.url === '/v6/servers/home') {
        return send(200, { results: [
          { serverId: 'F4000AAAA', deviceName: 'Living Room', consoleType: 'XboxSeriesX', powerState: 'ConnectedStandby' },
          { serverId: 'F4000BBBB', deviceName: 'Office', consoleType: 'XboxOneS', powerState: 'Off' },
        ] });
      }
      if (req.method === 'POST' && req.url === '/v5/sessions/home/play') {
        const origin = `http://127.0.0.1:${server.address().port}`;
        const body202 = typeof playResponse === 'function' ? playResponse(origin) : (playResponse || { sessionPath: 'v5/sessions/home/sess1', state: 'Provisioning' });
        return send(202, body202);
      }
      if (req.method === 'GET' && req.url === `${base}/state`) {
        const n = hit('state');
        return send(200, { state: states[Math.min(n - 1, states.length - 1)] });
      }
      if (req.method === 'GET' && req.url === `${base}/configuration`) return send(200, { keepAlivePulseInSeconds: 30 });
      if (req.method === 'POST' && req.url === `${base}/sdp`) return send(202);
      if (req.method === 'GET' && req.url === `${base}/sdp`) {
        return hit('sdp') < 3 ? send(204) : send(200, { exchangeResponse: JSON.stringify({ sdp: 'v=0\r\nANSWER', status: 200 }) });
      }
      if (req.method === 'POST' && req.url === `${base}/ice`) return send(202);
      if (req.method === 'GET' && req.url === `${base}/ice` && iceReply) {
        const r = iceReply(hit('ice'));
        return send(r.status, r.body);
      }
      if (req.method === 'GET' && req.url === `${base}/ice`) {
        return hit('ice') < 2 ? send(204) : send(200, { exchangeResponse: JSON.stringify([
          { candidate: 'a=candidate:1 1 UDP 2130706431 192.168.1.50 49005 typ host ', sdpMLineIndex: '0', sdpMid: '0' },
          { candidate: 'a=end-of-candidates', sdpMLineIndex: '0', sdpMid: '0' },
        ]) });
      }
      if (req.method === 'POST' && req.url === `${base}/keepalive`) return send(400, { code: 'SessionInUnexpectedState', message: 'KeepAlive : SdpExchangeComplete' });
      if (req.method === 'DELETE' && req.url === base) return send(200);
      return send(404, { code: 'NotFound' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    seen, counters,
    baseUri: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

module.exports = { startMockXHome };
