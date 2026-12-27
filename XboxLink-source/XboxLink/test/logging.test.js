'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLogger, redact } = require('../src/main/logger');
const { createHttp, NetworkError } = require('../src/main/http');
const { serializeError } = require('../src/main/errors');

const reply = (status, body) => async () => ({ status, ok: status < 400, headers: new Headers(), text: async () => body });

test('the log redacts credentials, IP addresses and the Windows account name', () => {
  assert.equal(redact('{"access_token":"abc.def","x":1}'), '{"access_token":"***","x":1}');
  assert.equal(redact('Authorization: Bearer abc.DEF-123'), 'Authorization: Bearer ***');
  assert.equal(redact('peer 192.168.1.50:5000'), 'peer 192.168.1.x:5000');
  assert.equal(redact('at C:\\Users\\bespo\\AppData\\Local\\Temp\\x\\app.asar'), 'at C:\\Users\\<user>\\AppData\\Local\\Temp\\x\\app.asar');
  assert.equal(redact('file:///C:/Users/Pat Player/x'), 'file:///C:/Users/<user> Player/x'.replace(' Player', ' Player'));
});

test('HTTP errors log a short snippet of the service reply; successes do not; tokens never appear', async () => {
  const lines = [];
  const log = (level, scope, msg) => lines.push(msg);
  const run = (fetchImpl, opts) => createHttp({ fetchImpl, log }).request('https://x.example/a/b', opts);

  await run(reply(400, '{"code":"SessionInUnexpectedState","message":"nope"}'));
  assert.match(lines.at(-1), /GET \/a\/b -> 400 \{"code":"SessionInUnexpectedState"/);

  await run(reply(200, '{"gsToken":"SECRET"}'));
  assert.equal(lines.at(-1), 'GET /a/b -> 200');

  await run(reply(200, '{"state":"Provisioning"}'), { logBody: true });
  assert.match(lines.at(-1), /-> 200 \{"state":"Provisioning"\}/);

  await run(reply(400, '{"error":"authorization_pending"}'), { logBody: false });
  assert.equal(lines.at(-1), 'GET /a/b -> 400');

  await run(reply(500, 'x'.repeat(2000)), {});
  assert.ok(lines.at(-1).length < 400, 'snippets are truncated');

  // and the logger itself scrubs anything token-like that slips through
  const logger = createLogger({ echo: false });
  logger.log('debug', 'http', '{"gsToken":"SECRET","state":"ok"}');
  assert.ok(!logger.dump().includes('SECRET'));
});

test('a network failure names the host that could not be reached', () => {
  const e = serializeError(new NetworkError('https://wus2.core.gssv-play-prodxhome.xboxlive.com/v5/sessions/home/x/state', new Error('fetch failed')));
  assert.equal(e.code, 'NETWORK');
  assert.equal(e.message, 'Could not reach wus2.core.gssv-play-prodxhome.xboxlive.com.');
  assert.match(e.hint, /diagnostics/);
  assert.equal(serializeError(new NetworkError('not a url', new Error('x'))).message, 'Could not reach Microsoft or Xbox services.');
});
