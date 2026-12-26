'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Auth, URLS, DEFAULT_CLIENT_ID } = require('../src/main/auth');
const { createHttp } = require('../src/main/http');
const { createStore } = require('../src/main/store');

const fakeCrypto = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`enc:${s}`),
  decryptString: (b) => b.toString().slice(4),
};

function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}

function jsonResponse(status, body) {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(), text: async () => JSON.stringify(body) };
}

function makeEnv(routes) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = init.body && String(init.headers['Content-Type']).includes('json') ? JSON.parse(init.body) : init.body;
    calls.push({ url, method: init.method, body, headers: init.headers });
    const handler = routes[url];
    if (!handler) throw new Error(`unexpected request ${url}`);
    return handler(body, calls.filter((c) => c.url === url).length);
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xboxlink-auth-'));
  const store = createStore({ dir, crypto: fakeCrypto });
  const http = createHttp({ fetchImpl, sleep: async () => {} });
  const auth = new Auth({ http, store, sleep: async () => {} });
  return { auth, store, calls, dir };
}

const happyRoutes = () => ({
  [URLS.deviceCode]: () => jsonResponse(200, { device_code: 'DEV', user_code: 'ABCD1234', verification_uri: 'https://www.microsoft.com/link', expires_in: 900, interval: 5 }),
  [URLS.token]: (body, n) => {
    if (String(body).includes('device_code')) {
      if (n === 1) return jsonResponse(400, { error: 'authorization_pending' });
      if (n === 2) return jsonResponse(400, { error: 'slow_down' });
      return jsonResponse(200, { access_token: 'ACCESS1', refresh_token: 'REFRESH1', id_token: jwt({ name: 'Pat Player' }) });
    }
    return jsonResponse(200, { access_token: 'ACCESS2', refresh_token: 'REFRESH2', id_token: jwt({ name: 'Pat Player' }) });
  },
  [URLS.xblUser]: () => jsonResponse(200, { Token: 'USERTOKEN', DisplayClaims: { xui: [{ uhs: 'hash' }] } }),
  [URLS.xsts]: () => jsonResponse(200, { Token: 'XSTSTOKEN', DisplayClaims: { xui: [{ uhs: 'hash' }] } }),
  [URLS.gssvLogin]: () => jsonResponse(200, {
    gsToken: 'GSTOKEN', durationInSeconds: 3600,
    offeringSettings: { regions: [{ name: 'EastUS', baseUri: 'https://eus.core.gssv-play-prodxhome.xboxlive.com/', isDefault: false }, { name: 'UKSouth', baseUri: 'https://uks.core.gssv-play-prodxhome.xboxlive.com/', isDefault: true }] },
  }),
});

test('device-code sign-in walks the whole chain in order with the documented bodies', async () => {
  const { auth, store, calls } = makeEnv(happyRoutes());
  const codes = [];
  auth.on('device-code', (c) => codes.push(c));
  await auth.signIn();

  assert.equal(codes.length, 1);
  assert.equal(codes[0].userCode, 'ABCD1234');

  const order = calls.map((c) => c.url);
  assert.deepEqual(order, [URLS.deviceCode, URLS.token, URLS.token, URLS.token, URLS.xblUser, URLS.xsts, URLS.gssvLogin]);

  assert.ok(String(calls[0].body).includes(`client_id=${DEFAULT_CLIENT_ID}`));
  assert.ok(String(calls[0].body).includes('scope=xboxlive.signin'));
  assert.equal(calls[4].body.Properties.RpsTicket, 'd=ACCESS1');
  assert.equal(calls[4].body.RelyingParty, 'http://auth.xboxlive.com');
  assert.deepEqual(calls[5].body.Properties.UserTokens, ['USERTOKEN']);
  assert.equal(calls[5].body.RelyingParty, 'http://gssv.xboxlive.com/');
  assert.deepEqual(calls[6].body, { token: 'XSTSTOKEN', offeringId: 'xhome' });
  assert.equal(calls[6].headers['x-gssv-client'], 'XboxComBrowser');

  assert.equal(auth.isSignedIn(), true);
  assert.equal(auth.profile().name, 'Pat Player');
  assert.equal(store.getSecrets().refreshToken, 'REFRESH1');
});

test('streaming session uses the default region, trims the base URI and is cached', async () => {
  const { auth, calls } = makeEnv(happyRoutes());
  await auth.signIn();
  const before = calls.length;
  const s1 = await auth.getStreamingSession();
  const s2 = await auth.getStreamingSession();
  assert.equal(s1.baseUri, 'https://uks.core.gssv-play-prodxhome.xboxlive.com');
  assert.equal(s1.gsToken, 'GSTOKEN');
  assert.equal(s1, s2);
  assert.equal(calls.length, before, 'cached session must not hit the network again');
});

test('a later launch refreshes from the stored refresh token and rotates it', async () => {
  const env = makeEnv(happyRoutes());
  await env.auth.signIn();

  // a new Auth instance simulates the next app launch (store is reloaded from disk)
  const store2 = createStore({ dir: env.dir, crypto: fakeCrypto });
  assert.equal(store2.getSecrets().refreshToken, 'REFRESH1');
  const calls = [];
  const routes = happyRoutes();
  const http = createHttp({
    fetchImpl: async (url, init) => { calls.push({ url, body: init.body }); const b = init.body && String(init.headers['Content-Type']).includes('json') ? JSON.parse(init.body) : init.body; return routes[url](b, 3); },
    sleep: async () => {},
  });
  const auth2 = new Auth({ http, store: store2, sleep: async () => {} });
  await auth2.getStreamingSession();
  assert.ok(String(calls[0].body).includes('grant_type=refresh_token'));
  assert.ok(String(calls[0].body).includes('refresh_token=REFRESH1'));
  assert.equal(store2.getSecrets().refreshToken, 'REFRESH2');
});

test('XSTS error codes become plain-language errors and sign-out state is clean', async () => {
  const routes = happyRoutes();
  routes[URLS.xsts] = () => jsonResponse(401, { Identity: '0', XErr: 2148916233 });
  const { auth, store } = makeEnv(routes);
  await assert.rejects(() => auth.signIn(), (e) => e.code === 'XSTS_NO_XBOX_ACCOUNT' && /gamertag/.test(e.hint));
  assert.equal(auth.isSignedIn(), false, 'a failed chain must not leave the person half signed in');
  assert.deepEqual(store.getSecrets(), {});
});

test('declined and expired device codes are reported distinctly; cancel aborts polling', async () => {
  const routes = happyRoutes();
  routes[URLS.token] = () => jsonResponse(400, { error: 'authorization_declined' });
  let env = makeEnv(routes);
  await assert.rejects(() => env.auth.signIn(), (e) => e.code === 'AUTH_DECLINED');

  routes[URLS.token] = () => jsonResponse(400, { error: 'expired_token' });
  env = makeEnv(routes);
  await assert.rejects(() => env.auth.signIn(), (e) => e.code === 'AUTH_EXPIRED');

  const pending = happyRoutes();
  pending[URLS.token] = () => jsonResponse(400, { error: 'authorization_pending' });
  env = makeEnv(pending);
  env.auth._sleep = (ms, signal) => new Promise((resolve, reject) => {
    const t = setTimeout(resolve, 5);
    signal.addEventListener('abort', () => { clearTimeout(t); const e = new Error('Cancelled'); e.name = 'AbortError'; reject(e); }, { once: true });
  });
  const p = env.auth.signIn();
  setTimeout(() => env.auth.cancelSignIn(), 20);
  await assert.rejects(() => p, (e) => e.name === 'AbortError');
});

test('an Azure app that is not a public client gets an actionable hint', async () => {
  const routes = happyRoutes();
  routes[URLS.deviceCode] = () => jsonResponse(400, { error: 'invalid_client', error_description: "AADSTS7000218: The request body must contain the following parameter: 'client_assertion' or 'client_secret'.\r\nTrace ID: x" });
  const { auth } = makeEnv(routes);
  await assert.rejects(() => auth.signIn(), (e) => e.code === 'AUTH_START_FAILED' && /public client/i.test(e.hint));
});
