'use strict';

/**
 * An error the UI can show to a person: a stable code, a plain-language message
 * and (where we know one) a concrete next step.
 */
class XboxLinkError extends Error {
  constructor(code, message, { hint, details } = {}) {
    super(message);
    this.name = 'XboxLinkError';
    this.code = code;
    this.hint = hint || '';
    this.details = details;
  }
}

function serializeError(err) {
  if (err instanceof XboxLinkError) {
    return { code: err.code, message: err.message, hint: err.hint };
  }
  if (err && err.name === 'AbortError') {
    return { code: 'CANCELLED', message: 'Cancelled.', hint: '' };
  }
  if (err && err.name === 'NetworkError') {
    return {
      code: 'NETWORK',
      message: 'Could not reach Microsoft or Xbox services.',
      hint: 'Check your internet connection (and any VPN, firewall or DNS filter), then try again.',
    };
  }
  return { code: 'INTERNAL', message: 'Something unexpected went wrong.', hint: 'Copy the diagnostics from Settings if you want to report it.' };
}

module.exports = { XboxLinkError, serializeError };
