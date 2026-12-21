'use strict';

const MAX_ENTRIES = 400;

/** Remove anything that looks like a credential or a private address before it is stored or shown. */
function redact(text) {
  return String(text)
    .replace(/("(?:access_token|refresh_token|id_token|Token|gsToken|token|userToken|device_code|RpsTicket|Authorization)"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/(Bearer\s+)[A-Za-z0-9\-_.=]+/g, '$1***')
    .replace(/\b(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}\b/g, '$1.x')
    .replace(/([A-Za-z]:[\\/]+Users[\\/]+)[^\\/\s]+/gi, '$1<user>');
}

function createLogger({ echo = true } = {}) {
  const entries = [];
  const listeners = new Set();

  function log(level, scope, message) {
    const entry = { t: new Date().toISOString(), level, scope, message: redact(message) };
    entries.push(entry);
    if (entries.length > MAX_ENTRIES) entries.shift();
    if (echo && level !== 'debug') {
      (level === 'error' ? console.error : console.log)(`[${scope}] ${entry.message}`);
    }
    for (const fn of listeners) {
      try { fn(entry); } catch { /* listener errors must never break logging */ }
    }
  }

  return {
    log,
    entries: () => entries.slice(),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    dump() {
      return entries.map((e) => `${e.t} ${e.level.toUpperCase()} [${e.scope}] ${e.message}`).join('\n');
    },
  };
}

module.exports = { createLogger, redact };
