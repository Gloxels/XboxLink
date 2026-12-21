'use strict';

const { EventEmitter } = require('node:events');
const { XboxLinkError } = require('./errors');
const { abortError } = require('./http');

// A community-shared public client id (it is NOT registered to XboxLink). You can swap in your own
// Azure app registration (public client, personal accounts) under Settings > Advanced.
const DEFAULT_CLIENT_ID = '1f907974-e22b-4810-a9de-d9647380c97e';
const SCOPE = 'xboxlive.signin openid profile offline_access';
const AAD = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';

const URLS = {
  deviceCode: `${AAD}/devicecode`,
  token: `${AAD}/token`,
  xblUser: 'https://user.auth.xboxlive.com/user/authenticate',
  xsts: 'https://xsts.auth.xboxlive.com/xsts/authorize',
  gssvLogin: 'https://xhome.gssv-play-prod.xboxlive.com/v2/login/user',
};

// Documented XSTS error codes (same ones Minecraft launchers see).
const XSTS_ERRORS = {
  2148916233: ['XSTS_NO_XBOX_ACCOUNT', 'This Microsoft account has no Xbox profile yet.',
    'Sign in once on your console or at xbox.com to create a gamertag, then try again.'],
  2148916235: ['XSTS_REGION', 'Xbox services are not available for this account\u2019s country or region.', ''],
  2148916236: ['XSTS_ADULT_VERIFY', 'This account needs adult verification before it can use Xbox services.', 'Finish verification on xbox.com, then try again.'],
  2148916237: ['XSTS_ADULT_VERIFY', 'This account needs adult verification before it can use Xbox services.', 'Finish verification on xbox.com, then try again.'],
  2148916238: ['XSTS_CHILD', 'This is a child account. An adult must add it to a Microsoft family group first.', 'Ask the family organizer to add the account, then try again.'],
};

function decodeJwtPayload(jwt) {
  try {
    const part = String(jwt).split('.')[1];
    return JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

function firstLine(s) { return String(s || '').split(/\r?\n/)[0]; }

class Auth extends EventEmitter {
  /**
   * @param {object} deps
   * @param {{request: Function}} deps.http
   * @param {object} deps.store            createStore() result
   * @param {() => string} [deps.getClientId]   returns an override client id or ''
   * @param {() => string} [deps.getGssvClient] value for the x-gssv-client header
   */
  constructor({ http, store, log = () => {}, now = Date.now, getClientId = () => '', getGssvClient = () => 'XboxComBrowser', sleep }) {
    super();
    this.http = http;
    this.store = store;
    this.log = log;
    this.now = now;
    this.getClientId = getClientId;
    this.getGssvClient = getGssvClient;
    this._sleep = sleep || ((ms, signal) => new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(abortError(signal)); }, { once: true });
    }));
    this._cache = null;
    this._inflight = null;
    this._signInAbort = null;
  }

  get clientId() { return this.getClientId() || DEFAULT_CLIENT_ID; }
  isSignedIn() { return !!this.store.getSecrets().refreshToken; }
  profile() { return this.store.getSecrets().profile || null; }
  snapshot() { return { signedIn: this.isSignedIn(), profile: this.profile(), canRemember: this.store.canPersistSecrets }; }

  /** Interactive sign-in with the OAuth device-code flow. Emits 'device-code' then resolves when finished. */
  async signIn() {
    if (this._signInAbort) throw new XboxLinkError('BUSY', 'Sign-in is already in progress.');
    const ctrl = new AbortController();
    this._signInAbort = ctrl;
    try {
      const dc = await this._requestDeviceCode(ctrl.signal);
      this.emit('device-code', {
        userCode: dc.user_code,
        verificationUri: dc.verification_uri || 'https://www.microsoft.com/link',
        expiresIn: dc.expires_in,
      });
      const tokens = await this._pollForToken(dc, ctrl.signal);
      this._persistAad(tokens);
      try {
        await this.getStreamingSession({ force: true, accessToken: tokens.access_token });
      } catch (err) {
        this.store.clearSecrets(); // do not stay "signed in" with a chain the Xbox side rejects
        throw err;
      }
      this.emit('state', this.snapshot());
    } finally {
      this._signInAbort = null;
    }
  }

  cancelSignIn() { if (this._signInAbort) this._signInAbort.abort(); }

  signOut() {
    this.cancelSignIn();
    this.store.clearSecrets();
    this._cache = null;
    this.emit('state', this.snapshot());
  }

  invalidateStreaming() { this._cache = null; }

  /** Returns { gsToken, baseUri, regions } - refreshing the whole token chain from the refresh token when needed. */
  async getStreamingSession({ force = false, accessToken } = {}) {
    if (!force && this._cache && this._cache.expiresAt > this.now() + 60_000) return this._cache;
    if (this._inflight) return this._inflight;
    this._inflight = (async () => {
      const access = accessToken || await this._refreshAad();
      const user = await this._xblUser(access);
      const xsts = await this._xsts(user.Token);
      const gs = await this._gssvLogin(xsts.Token);
      const regions = (gs.offeringSettings && gs.offeringSettings.regions) || [];
      const region = regions.find((r) => r.isDefault) || regions[0];
      if (!gs.gsToken || !region || !region.baseUri) {
        throw new XboxLinkError('STREAM_LOGIN_SHAPE', 'The Xbox streaming service answered in an unexpected way.',
          { hint: 'The service may have changed. Check for an XboxLink update.' });
      }
      const lifetimeMs = Math.min(((gs.durationInSeconds || 3600) * 1000) - 120_000, 55 * 60_000);
      this._cache = {
        gsToken: gs.gsToken,
        baseUri: String(region.baseUri).replace(/\/+$/, ''),
        regions: regions.map((r) => ({ name: r.name, baseUri: r.baseUri, isDefault: !!r.isDefault })),
        expiresAt: this.now() + Math.max(lifetimeMs, 60_000),
      };
      this.log('info', 'auth', `Streaming session ready (region ${region.name || 'default'}).`);
      return this._cache;
    })().finally(() => { this._inflight = null; });
    return this._inflight;
  }

  // ---- steps -------------------------------------------------------------------------------

  async _requestDeviceCode(signal) {
    const res = await this.http.request(URLS.deviceCode, { method: 'POST', form: { client_id: this.clientId, scope: SCOPE }, signal, label: 'devicecode' });
    if (!res.ok || !res.json || !res.json.device_code) {
      const desc = firstLine(res.json && res.json.error_description);
      const publicClient = /7000218|client_assertion|client_secret/i.test(desc);
      throw new XboxLinkError('AUTH_START_FAILED', desc || `Could not start sign-in (HTTP ${res.status}).`, {
        hint: publicClient ? 'In your Azure app registration, enable "Allow public client flows".' : 'Check your internet connection and try again.',
      });
    }
    return res.json;
  }

  async _pollForToken(dc, signal) {
    let interval = Math.max(1, dc.interval || 5) * 1000;
    const deadline = this.now() + (dc.expires_in || 900) * 1000;
    while (this.now() < deadline) {
      await this._sleep(interval, signal);
      const res = await this.http.request(URLS.token, {
        method: 'POST', signal, label: 'token (device code)', logBody: false,
        form: { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: this.clientId, device_code: dc.device_code },
      });
      if (res.ok && res.json && res.json.access_token) return res.json;
      const err = res.json && res.json.error;
      if (err === 'authorization_pending') continue;
      if (err === 'slow_down') { interval += 5000; continue; }
      if (err === 'authorization_declined') throw new XboxLinkError('AUTH_DECLINED', 'Sign-in was declined.', { hint: 'Start again and approve the request.' });
      if (err === 'expired_token' || err === 'bad_verification_code') break;
      throw new XboxLinkError('AUTH_FAILED', firstLine(res.json && res.json.error_description) || `Sign-in failed (HTTP ${res.status}).`);
    }
    throw new XboxLinkError('AUTH_EXPIRED', 'The sign-in code expired.', { hint: 'Start sign-in again to get a new code.' });
  }

  _persistAad(tokens) {
    const claims = decodeJwtPayload(tokens.id_token);
    const name = claims.name || claims.preferred_username || claims.email || '';
    const next = { refreshToken: tokens.refresh_token };
    if (name) next.profile = { name: String(name).slice(0, 80) };
    this.store.setSecrets(next);
  }

  async _refreshAad() {
    const { refreshToken } = this.store.getSecrets();
    if (!refreshToken) throw new XboxLinkError('NOT_SIGNED_IN', 'You are not signed in.', { hint: 'Sign in with your Microsoft account.' });
    const res = await this.http.request(URLS.token, {
      method: 'POST', label: 'token (refresh)', retries: 1,
      form: { grant_type: 'refresh_token', client_id: this.clientId, refresh_token: refreshToken, scope: SCOPE },
    });
    if (!res.ok || !res.json || !res.json.access_token) {
      if (res.json && res.json.error === 'invalid_grant') {
        this.store.clearSecrets();
        this._cache = null;
        this.emit('state', this.snapshot());
        throw new XboxLinkError('SESSION_EXPIRED', 'Your Microsoft sign-in expired.', { hint: 'Sign in again.' });
      }
      throw new XboxLinkError('AUTH_REFRESH_FAILED', firstLine(res.json && res.json.error_description) || `Could not refresh sign-in (HTTP ${res.status}).`);
    }
    this._persistAad(res.json);
    return res.json.access_token;
  }

  async _xblUser(accessToken) {
    const res = await this.http.request(URLS.xblUser, {
      method: 'POST', headers: { 'x-xbl-contract-version': '1' }, label: 'xbl user', retries: 1,
      json: {
        Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${accessToken}` },
        RelyingParty: 'http://auth.xboxlive.com',
        TokenType: 'JWT',
      },
    });
    if (!res.ok || !res.json || !res.json.Token) {
      throw new XboxLinkError('XBL_FAILED', `Xbox Live sign-in failed (HTTP ${res.status}).`, { hint: 'Try signing in again.' });
    }
    return res.json;
  }

  async _xsts(userToken) {
    const res = await this.http.request(URLS.xsts, {
      method: 'POST', headers: { 'x-xbl-contract-version': '1' }, label: 'xsts', retries: 1,
      json: {
        Properties: { SandboxId: 'RETAIL', UserTokens: [userToken] },
        RelyingParty: 'http://gssv.xboxlive.com/',
        TokenType: 'JWT',
      },
    });
    if (!res.ok || !res.json || !res.json.Token) {
      const known = res.json && XSTS_ERRORS[res.json.XErr];
      if (known) throw new XboxLinkError(known[0], known[1], { hint: known[2] });
      throw new XboxLinkError('XSTS_FAILED', `Xbox authorization failed (HTTP ${res.status}).`, { hint: 'Try signing in again.' });
    }
    return res.json;
  }

  async _gssvLogin(xstsToken) {
    const res = await this.http.request(URLS.gssvLogin, {
      method: 'POST', headers: { 'x-gssv-client': this.getGssvClient() }, label: 'gssv login', retries: 1,
      json: { token: xstsToken, offeringId: 'xhome' },
    });
    if (!res.ok || !res.json) {
      throw new XboxLinkError('STREAM_LOGIN_FAILED', `The Xbox streaming service refused sign-in (HTTP ${res.status}).`, {
        hint: 'Remote Play may be unavailable for this account, or the service changed. Check for an XboxLink update.',
      });
    }
    return res.json;
  }
}

module.exports = { Auth, DEFAULT_CLIENT_ID, SCOPE, URLS, XSTS_ERRORS, decodeJwtPayload };
