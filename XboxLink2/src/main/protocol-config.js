'use strict';

const fs = require('node:fs');

function isObject(v) { return v && typeof v === 'object' && !Array.isArray(v); }

function deepMerge(base, extra) {
  const out = { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = isObject(v) && isObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

/**
 * Loads the shipped protocol constants and merges an optional override file from the data folder,
 * so a changed value can be tried without rebuilding the app.
 */
function loadProtocol({ baseFile, overrideFile, log = () => {} }) {
  const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));
  delete base._readme;
  if (overrideFile && fs.existsSync(overrideFile)) {
    try {
      const extra = JSON.parse(fs.readFileSync(overrideFile, 'utf8'));
      log('info', 'protocol', `Using overrides from ${overrideFile}`);
      return deepMerge(base, extra);
    } catch (e) {
      log('warn', 'protocol', `Ignoring unreadable override file: ${e.message}`);
    }
  }
  return base;
}

module.exports = { loadProtocol, deepMerge };
