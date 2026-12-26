'use strict';

const { XboxLinkError } = require('./errors');
const { abortError } = require('./http');

/** "XboxSeriesX" -> "Xbox Series X" */
function friendlyType(t) {
  if (!t) return 'Xbox';
  return String(t).replace(/^Xbox/, 'Xbox ').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/\s+/g, ' ').trim();
}

function normalizeConsole(c) {
  return {
    serverId: String(c.serverId),
    name: c.deviceName || 'Xbox',
    type: friendlyType(c.consoleType),
    powerState: c.powerState || 'Unknown',
    outOfHomeWarning: !!c.outOfHomeWarning,
    wirelessWarning: !!c.wirelessWarning,
  };
}

/**
 * The service returns the session path without a leading slash ("v5/sessions/home/<id>"); older or
 * future shapes may include one, or even a full URL. Always return "/v5/..." or '' when unusable.
 */
function normalizeSessionPath(raw) {
  if (!raw) return '';
  let p = String(raw).trim();
  if (/^https?:\/\//i.test(p)) {
    try { p = new URL(p).pathname; } catch { return ''; }
  }
  p = p.split('?')[0].replace(/^\/+/, '').replace(/\/+$/, '');
  return p ? `/${p}` : '';
}

/** SDP/ICE answers arrive as { exchangeResponse: "<json string>" } (or already as an object / array). */
function parseExchange(json) {
  if (json == null) return null;
  let v = Object.prototype.hasOwnProperty.call(json, 'exchangeResponse') ? json.exchangeResponse : json;
  if (typeof v === 'string') {
    try { v = JSON.parse(v); } catch { return null; }
  }
  return v;
}

/**
 * Pulls candidate objects out of whatever the service sent: an array, { candidates: [...] }, strings holding JSON,
 * nested wrappers, or bare "a=candidate:..." lines. Unknown wrappers are searched recursively.
 */
function extractCandidates(value, depth = 0, out = []) {
  if (value == null || depth > 6) return out;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t.startsWith('{') || t.startsWith('[') || t.startsWith('"')) {
      try { return extractCandidates(JSON.parse(t), depth + 1, out); } catch { /* fall through to line scan */ }
    }
    let lines = 0;
    for (const line of t.split(/\r?\n/)) {
      const l = line.trim();
      if (/^a?=?candidate:/i.test(l)) { out.push({ candidate: l }); lines++; }
    }
    if (lines) return out;
    for (const m of t.match(/(?:a=)?candidate:[^"\r\n]+/gi) || []) out.push({ candidate: m });
    return out;
  }
  if (Array.isArray(value)) {
    for (const v of value) extractCandidates(v, depth + 1, out);
    return out;
  }
  if (typeof value === 'object') {
    if (typeof value.candidate === 'string') { out.push(value); return out; }
    for (const v of Object.values(value)) extractCandidates(v, depth + 1, out);
  }
  return out;
}

function normalizeRemoteCandidate(c) {
  if (!c || typeof c.candidate !== 'string') return null;
  const text = c.candidate.trim();
  if (!text || /end-of-candidates/i.test(text)) return null;
  return {
    candidate: text,
    sdpMid: c.sdpMid != null ? String(c.sdpMid) : '0',
    sdpMLineIndex: Number.isFinite(Number(c.sdpMLineIndex)) ? Number(c.sdpMLineIndex) : 0,
  };
}

class XHomeClient {
  constructor({ http, auth, protocol, log = () => {}, now = Date.now, sleep }) {
    this.http = http;
    this.auth = auth;
    this.protocol = protocol;
    this.log = log;
    this.now = now;
    this._sleep = sleep || ((ms, signal) => new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(abortError(signal)); }, { once: true });
    }));
  }

  _headers(gsToken) {
    return { Authorization: `Bearer ${gsToken}`, 'x-gssv-client': this.protocol.gssvClientHeader || 'XboxComBrowser' };
  }

  async _ctx() { return this.auth.getStreamingSession(); }

  /** Turns an unexpected HTTP response into something a person can act on. */
  _stepError(res, doing) {
    const body = res.json || {};
    const details = body.errorDetails || {};
    const code = String(body.code || body.errorCode || details.code || '');
    const message = body.message || details.message || '';

    if (res.status === 401 || res.status === 403) {
      this.auth.invalidateStreaming();
      return new XboxLinkError('STREAM_AUTH', 'The Xbox streaming service rejected your sign-in.', { hint: 'Sign out in Settings, sign in again, and retry.' });
    }
    if (/WaitingForServerToRegister/i.test(code)) {
      return new XboxLinkError('CONSOLE_NOT_REGISTERED', 'The console has not registered with the streaming service.', {
        hint: 'Leave it on the home screen for a minute. On the Xbox: Settings > Devices & connections > Remote features > enable remote features, and set the power mode to Sleep. DNS filters must allow wns.windows.com.',
      });
    }
    if (res.status === 404) {
      return new XboxLinkError('CONSOLE_NOT_FOUND', 'The Xbox streaming service could not find that console.', { hint: 'Refresh the console list and try again.' });
    }
    return new XboxLinkError('STREAM_SERVICE_ERROR', `Could not ${doing}${code ? ` (${code})` : ` (HTTP ${res.status})`}.`, { hint: message || 'Try again. If it keeps failing, copy the diagnostics from Settings.' });
  }

  async listConsoles() {
    const { gsToken, baseUri } = await this._ctx();
    // The path has moved between service versions, so try newest first.
    for (const v of ['v6', 'v5', 'v4']) {
      const res = await this.http.request(`${baseUri}/${v}/servers/home`, { headers: this._headers(gsToken), retries: 2, label: `${v}/servers/home` });
      if (res.status === 404) continue;
      if (!res.ok) throw this._stepError(res, 'load your consoles');
      const items = (res.json && (res.json.results || res.json.servers)) || [];
      return items.filter((c) => c && c.serverId).map(normalizeConsole);
    }
    throw new XboxLinkError('NO_CONSOLE_ENDPOINT', 'The console list endpoint was not found.', { hint: 'The service may have changed. Check for an XboxLink update.' });
  }

  playBody({ serverId, locale = 'en-US' }) {
    const p = this.protocol.play;
    return {
      titleId: p.titleId,
      systemUpdateGroup: p.systemUpdateGroup,
      settings: { ...p.settings, locale, timezoneOffsetMinutes: -new Date().getTimezoneOffset() },
      serverId,
      fallbackRegionNames: p.fallbackRegionNames || [],
    };
  }

  sdpBody(offerSdp) {
    return { messageType: 'offer', sdp: offerSdp, configuration: this.protocol.sdpConfiguration };
  }

  async createSession(serverId, { locale = 'en-US', signal } = {}) {
    const { gsToken, baseUri } = await this._ctx();
    const res = await this.http.request(`${baseUri}/v5/sessions/home/play`, {
      method: 'POST', headers: this._headers(gsToken), json: this.playBody({ serverId, locale }), signal, label: 'sessions/home/play', logBody: true,
    });
    if (!res.ok) throw this._stepError(res, 'start a streaming session');
    const j = res.json || {};
    const sessionPath = normalizeSessionPath(j.sessionPath) || (j.sessionId ? `/v5/sessions/home/${j.sessionId}` : '');
    if (!sessionPath) {
      throw new XboxLinkError('BAD_RESPONSE', 'The streaming service did not return a session.', { hint: 'The service may have changed. Check for an XboxLink update.' });
    }
    return { id: j.sessionId || sessionPath.split('/').pop(), path: sessionPath, baseUri, serverId, createdAt: this.now() };
  }

  /** Polls the session until the console is provisioned. onState receives the raw service state string. */
  async waitForProvisioned(session, { signal, onState, timeoutMs = 90000 } = {}) {
    const started = this.now();
    let delay = 1000;
    let last = '';
    for (;;) {
      const { gsToken } = await this._ctx();
      const res = await this.http.request(`${session.baseUri}${session.path}/state`, { headers: this._headers(gsToken), signal, label: 'session state', logBody: true });
      if (!res.ok) throw this._stepError(res, 'check the session');
      const j = res.json || {};
      last = String(j.state || '');
      if (onState) onState(last, j);
      if (last === 'Provisioned') return j;
      if (last === 'Failed' || (j.errorDetails && j.errorDetails.code && last !== 'WaitingForServerToRegister')) {
        throw this._stepError({ status: 409, json: j }, 'wake the console');
      }
      if (this.now() - started > timeoutMs) {
        if (last === 'WaitingForServerToRegister') throw this._stepError({ status: 409, json: { code: 'WaitingForServerToRegister' } }, 'wake the console');
        throw new XboxLinkError('PROVISION_TIMEOUT', 'The console did not become ready in time.', {
          hint: `Last status: ${last || 'unknown'}. Make sure the console is on or in Sleep mode with remote features enabled.`,
        });
      }
      await this._sleep(delay, signal);
      delay = Math.min(delay + 500, 3000);
    }
  }

  async getConfiguration(session) {
    const { gsToken } = await this._ctx();
    const res = await this.http.request(`${session.baseUri}${session.path}/configuration`, { headers: this._headers(gsToken), label: 'session configuration', timeoutMs: 10000, logBody: true });
    if (!res.ok || !res.json) return { keepAliveSeconds: 0 };
    const j = res.json;
    return { keepAliveSeconds: Number(j.keepAlivePulseInSeconds || j.keepAliveSeconds || 0) || 0 };
  }

  /** softTimeout: give up quietly (returns null) instead of throwing when nothing usable arrives in time. */
  async _pollExchange(session, kind, { signal, timeoutMs, pick, softTimeout = false }) {
    const deadline = this.now() + timeoutMs;
    const url = `${session.baseUri}${session.path}/${kind}`;
    let lastSnippet = null;
    for (;;) {
      const { gsToken } = await this._ctx();
      const res = await this.http.request(url, { headers: this._headers(gsToken), signal, label: `${kind} GET`, timeoutMs: 15000 });
      if (res.status === 200) {
        const value = pick(parseExchange(res.json), res.text);
        if (value) return value;
        // the console itself can answer with an error (e.g. its agent failed to process our message)
        const agentError = res.json && res.json.errorDetails;
        if (agentError && agentError.code) {
          throw new XboxLinkError(`${kind.toUpperCase()}_REJECTED`, `The console reported an error during the ${kind.toUpperCase()} step.`, {
            hint: `${agentError.code}${agentError.message ? `: ${agentError.message}` : ''}`,
          });
        }
        // a 200 we could not use: show the shape once (credentials and addresses are redacted by the logger)
        const snippet = String(res.text || '').replace(/\s+/g, ' ').slice(0, 400);
        if (snippet !== lastSnippet) {
          lastSnippet = snippet;
          this.log('warn', 'xhome', `Reply to the ${kind.toUpperCase()} poll had nothing usable: ${snippet || '(empty)'}`);
        }
      } else if (res.status !== 204 && res.status !== 202) {
        throw this._stepError(res, `receive the ${kind.toUpperCase()} answer`);
      }
      if (this.now() > deadline) {
        if (softTimeout) return null;
        throw new XboxLinkError(`${kind.toUpperCase()}_TIMEOUT`, `The console did not answer the ${kind.toUpperCase()} exchange in time.`, {
          hint: 'Check that the console is awake and that nothing on your network blocks UDP.',
        });
      }
      await this._sleep(400, signal);
    }
  }

  /** Sends the WebRTC offer and returns the console's answer SDP. */
  async exchangeSdp(session, offerSdp, { signal, timeoutMs = 30000 } = {}) {
    const { gsToken } = await this._ctx();
    const post = await this.http.request(`${session.baseUri}${session.path}/sdp`, {
      method: 'POST', headers: this._headers(gsToken), json: this.sdpBody(offerSdp), signal, label: 'sdp POST', logBody: true,
    });
    if (!post.ok) throw this._stepError(post, 'send the connection offer');
    const answer = await this._pollExchange(session, 'sdp', {
      signal, timeoutMs,
      pick: (v) => (v && (v.sdp || (v.errorDetails && v.errorDetails.code)) ? v : null),
    });
    if (!answer.sdp) {
      throw new XboxLinkError('SDP_REJECTED', 'The console rejected the connection offer.', { hint: `Service said: ${answer.errorDetails && answer.errorDetails.code}` });
    }
    return answer.sdp;
  }

  /**
   * Sends our ICE candidates and returns the console's candidates. Receiving none is not fatal: once the console
   * has our candidates it can reach us (and the answer SDP may already carry its own), so the caller carries on.
   */
  async exchangeIce(session, localCandidates, { signal, timeoutMs } = {}) {
    const wait = timeoutMs || (this.protocol.timers && this.protocol.timers.iceExchangeTimeoutMs) || 8000;
    const { gsToken } = await this._ctx();
    const post = await this.http.request(`${session.baseUri}${session.path}/ice`, {
      method: 'POST', headers: this._headers(gsToken), json: { [(this.protocol.ice && this.protocol.ice.bodyKey) || 'candidates']: localCandidates }, signal, label: 'ice POST', logBody: true,
    });
    if (!post.ok) throw this._stepError(post, 'send network candidates');
    const list = await this._pollExchange(session, 'ice', {
      signal, timeoutMs: wait, softTimeout: true,
      pick: (v, raw) => {
        const found = extractCandidates(v != null ? v : raw).map(normalizeRemoteCandidate).filter(Boolean);
        const unique = [...new Map(found.map((c) => [c.candidate, c])).values()];
        return unique.length ? unique : null;
      },
    });
    if (!list) {
      this.log('warn', 'xhome', `The console sent no usable candidates within ${Math.round(wait / 1000)} s; continuing so it can connect to ours.`);
      return [];
    }
    return list;
  }

  /** REST keepalive. After SDP exchange the service answers 400 SessionInUnexpectedState - expected; the data channel keeps the session alive. */
  async keepalive(session) {
    const { gsToken } = await this._ctx();
    const res = await this.http.request(`${session.baseUri}${session.path}/keepalive`, { method: 'POST', headers: this._headers(gsToken), json: {}, label: 'keepalive', timeoutMs: 10000 });
    if (res.ok) return { ok: true, expected: false };
    if (res.status === 400 && /SessionInUnexpectedState/i.test(res.text || '')) return { ok: false, expected: true };
    throw this._stepError(res, 'keep the session alive');
  }

  async stop(session) {
    try {
      const { gsToken } = await this._ctx();
      await this.http.request(`${session.baseUri}${session.path}`, { method: 'DELETE', headers: this._headers(gsToken), label: 'session DELETE', timeoutMs: 8000 });
    } catch (e) {
      this.log('warn', 'xhome', `Could not end session cleanly: ${e.message}`);
    }
  }
}

module.exports = { XHomeClient, friendlyType, normalizeConsole, parseExchange, normalizeRemoteCandidate, normalizeSessionPath, extractCandidates };
