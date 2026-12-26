'use strict';

class HttpError extends Error {
  constructor(status, url, text) {
    super(`HTTP ${status} from ${safeHost(url)}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
    this.body = text;
  }
}

class NetworkError extends Error {
  constructor(url, cause) {
    super(`Network error contacting ${safeHost(url)}: ${(cause && cause.message) || cause}`);
    this.name = 'NetworkError';
    this.cause = cause;
    this.url = url;
  }
}

function safeHost(u) {
  try { return new URL(u).host; } catch { return String(u); }
}

function abortError(signal) {
  const e = new Error('Cancelled');
  e.name = 'AbortError';
  e.cause = signal && signal.reason;
  return e;
}

/**
 * Small fetch wrapper: timeouts, cancellation, bounded retries on network errors / 5xx,
 * and JSON parsing. It never throws for HTTP error statuses - callers decide what a 4xx means.
 */
function createHttp({ fetchImpl, log = () => {}, sleep } = {}) {
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

  async function request(url, opts = {}) {
    // logBody: true = always log a short snippet of the reply, false = never, undefined = only for HTTP errors
    const { method = 'GET', headers = {}, json, form, timeoutMs = 20000, retries = 0, signal, label, logBody } = opts;
    let body;
    const h = { Accept: 'application/json', ...headers };
    if (json !== undefined) {
      body = JSON.stringify(json);
      h['Content-Type'] = 'application/json';
    } else if (form) {
      body = new URLSearchParams(form).toString();
      h['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    for (let attempt = 0; ; attempt++) {
      if (signal && signal.aborted) throw abortError(signal);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
      const onAbort = () => ctrl.abort(signal.reason);
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await doFetch(url, { method, headers: h, body, signal: ctrl.signal });
        const text = await res.text();
        let parsed;
        if (text) {
          try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        }
        let where = label;
        if (!where) { try { where = new URL(url).pathname; } catch { where = url; } }
        const showBody = logBody === undefined ? res.status >= 400 : logBody;
        const snippet = showBody && text ? ` ${text.replace(/\s+/g, ' ').slice(0, 300)}` : '';
        log('debug', 'http', `${method} ${where} -> ${res.status}${snippet}`);
        if (res.status >= 500 && attempt < retries) {
          await wait(300 * 2 ** attempt);
          continue;
        }
        return { status: res.status, ok: res.ok, headers: res.headers, text, json: parsed };
      } catch (err) {
        if (signal && signal.aborted) throw abortError(signal);
        if (attempt < retries) {
          await wait(300 * 2 ** attempt);
          continue;
        }
        throw new NetworkError(url, err);
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }
  }

  return { request };
}

module.exports = { createHttp, HttpError, NetworkError, abortError };
