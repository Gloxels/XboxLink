import { api } from './api.js';
import { StreamConnection } from './stream/connection.js';
import { InputManager, KEY_LEGEND } from './stream/input.js';
import { BUTTON } from './stream/packet.js';
import { icons } from './ui/icons.js';
import {
  esc, relTime, padName, powerInfo, QUALITY_LABEL, fmtMbps, fmtMs, CONNECT_STEPS, initialSteps, advanceSteps,
} from './ui/format.js';

const $ = (sel, root = document) => root.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_RECONNECTS = 3;

// ---------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------

const freshStream = () => ({ conn: null, stats: null, controls: 'auto', attempts: 0, reconnecting: null, ending: false, healthySince: 0 });

const S = {
  screen: 'boot', // boot | signin | dashboard | connecting | stream | error
  version: '',
  protocol: null,
  settings: null,
  auth: { signedIn: false, profile: null, canRemember: true },
  deviceCode: null,
  signingIn: false,
  signinError: null,
  consoles: [],
  consolesState: 'idle', // idle | loading | ready | error
  consolesError: null,
  selectedId: '',
  connect: { name: '', serverId: '', type: '', steps: initialSteps(), cancelled: false },
  stream: freshStream(),
  pads: [],
  online: navigator.onLine,
  serviceReachable: null,
  lastPath: null,
  error: null,
  drawer: false,
  fullscreen: false,
  lastTrace: [],
};

let input = null;
let streamGen = 0; // bumped whenever a connection attempt starts or ends; stale async flows check it and stop quietly
let lastScreen = null;
let idleTimer = null;
let toastTimer = null;

// ---------------------------------------------------------------------------------------------
// Small view helpers
// ---------------------------------------------------------------------------------------------

const seg = (key, options, current, type = 'string') => `
  <div class="seg" role="radiogroup" aria-label="${esc(key)}">${options.map(([v, label]) => `
    <button role="radio" aria-checked="${String(current) === String(v)}" data-action="set" data-key="${esc(key)}" data-value="${esc(v)}" data-type="${type}">${esc(label)}</button>`).join('')}
  </div>`;

const sw = (key, on, label) => `<button class="switch" role="switch" aria-checked="${!!on}" aria-label="${esc(label)}" data-action="toggle" data-key="${esc(key)}"></button>`;

const select = (key, options, current) => `
  <select data-setting="${esc(key)}" data-type="number" aria-label="${esc(key)}">${options.map(([v, label]) => `
    <option value="${esc(v)}"${String(current) === String(v) ? ' selected' : ''}>${esc(label)}</option>`).join('')}
  </select>`;

function lens(state, big = false) {
  return `<div class="lens${big ? ' big' : ''}" data-state="${state}"><div class="lens-ring"></div><div class="lens-disc"></div><div class="lens-glyph">${icons.console}</div></div>`;
}

function uriLabel(uri) {
  try {
    const u = new URL(uri);
    return (u.host + u.pathname).replace(/^www\./, '').replace(/\/$/, '');
  } catch { return 'microsoft.com/link'; }
}

function errorBlock(err) {
  return `<div class="inline-error" role="alert">${esc(err.message)}${err.hint ? `<span>${esc(err.hint)}</span>` : ''}</div>`;
}

const selectedConsole = () => S.consoles.find((c) => c.serverId === S.selectedId) || null;

function pickDefaultConsole() {
  const last = S.settings && S.settings.lastConsoleId;
  const hit = S.consoles.find((c) => c.serverId === last)
    || S.consoles.find((c) => powerInfo(c.powerState).canConnect)
    || S.consoles[0];
  S.selectedId = hit ? hit.serverId : '';
}

// ---------------------------------------------------------------------------------------------
// Screens
// ---------------------------------------------------------------------------------------------

function renderBoot() {
  return `<section class="center"><div class="waiting"><span class="spinner"></span> Starting XboxLink</div></section>`;
}

function renderSignIn() {
  const dc = S.deviceCode;
  if (dc) {
    return `
    <section class="center panel glass rise">
      <div class="badge-big">${icons.user}</div>
      <h1>Enter this code to sign in</h1>
      <p>Open <b>${esc(uriLabel(dc.verificationUri))}</b> on any device and type the code below. XboxLink never sees your password.</p>
      <div class="device-code selectable" aria-label="Sign-in code">${esc(dc.userCode)}</div>
      <div class="actions">
        <button class="btn btn-primary" data-action="open-verify">Open sign-in page</button>
        <button class="btn" data-action="copy-code">${icons.copy} Copy code</button>
      </div>
      <div class="waiting"><span class="spinner"></span> Waiting for you to finish signing in</div>
      <div class="actions"><button class="btn btn-ghost" data-action="cancel-signin">Cancel</button></div>
    </section>`;
  }
  return `
  <section class="center panel glass rise">
    <div class="badge-big">${icons.gamepad}</div>
    <h1>Play your Xbox on this PC</h1>
    <p>Sign in with the Microsoft account you use on your console. XboxLink finds your console and streams its screen here.</p>
    ${S.signinError ? errorBlock(S.signinError) : ''}
    <div class="actions"><button class="btn btn-primary" data-action="sign-in"${S.signingIn ? ' disabled' : ''}>Sign in with Microsoft</button></div>
    <p class="fine">Unofficial app, not affiliated with or endorsed by Microsoft or Xbox.${S.auth.canRemember ? '' : ' Windows could not encrypt your sign-in, so you will be asked again next time.'}</p>
  </section>`;
}

const HELP_NO_CONSOLE = `
  <div class="help">
    <b>Set up your console once</b>
    <ol>
      <li>On the Xbox: <b>Settings &gt; Devices &amp; connections &gt; Remote features</b>, then turn on remote features.</li>
      <li>Set the power mode to <b>Sleep</b> so the console can wake up for you.</li>
      <li>Sign in on the console with the same Microsoft account you used here.</li>
    </ol>
  </div>`;

function heroBody() {
  if (S.consolesState === 'loading' || S.consolesState === 'idle') {
    return `<h1>Looking for your Xbox</h1><p class="note">Checking the consoles on your Microsoft account.</p><div class="cta"><div class="waiting"><span class="spinner"></span> One moment</div></div>`;
  }
  if (S.consolesState === 'error') {
    const e = S.consolesError || {};
    return `<h1>Couldn\u2019t load your consoles</h1>${errorBlock({ message: e.message || 'Something went wrong.', hint: e.hint })}
      <div class="cta"><button class="btn btn-primary" data-action="refresh">${icons.refresh} Try again</button></div>`;
  }
  const c = selectedConsole();
  if (!c) {
    return `<h1>No Xbox found</h1><p class="note">None of the consoles on this account have remote features turned on.</p>
      <div class="cta"><button class="btn" data-action="refresh">${icons.refresh} Check again</button></div>`;
  }
  const p = powerInfo(c.powerState);
  const warnings = [];
  if (c.wirelessWarning) warnings.push('<span class="chip"><span class="dot warn"></span>On Wi-Fi: a cable streams more smoothly</span>');
  if (c.outOfHomeWarning) warnings.push('<span class="chip"><span class="dot warn"></span>Away from the home network</span>');
  const note = !p.canConnect
    ? (c.powerState === 'Off'
      ? 'This console is fully off, so it can\u2019t be woken remotely. Turn it on, or set its power mode to Sleep.'
      : 'The console is busy right now. Try again in a moment.')
    : (c.powerState === 'ConnectedStandby' ? 'Your console will wake up when you connect.' : 'Ready when you are.');
  return `
    <h1>${esc(c.name)}</h1>
    <div class="meta">
      <span class="chip"><b>${esc(c.type)}</b></span>
      <span class="chip"><span class="dot ${p.tone}"></span>${esc(p.label)}</span>
      ${warnings.join('')}
    </div>
    <div class="cta">
      <button class="btn btn-primary" data-action="connect"${p.canConnect ? '' : ' disabled'}>Connect to Xbox</button>
      <button class="btn btn-ghost btn-icon" data-action="refresh" aria-label="Refresh consoles" title="Refresh consoles">${icons.refresh}</button>
    </div>
    <p class="note">${esc(note)}</p>`;
}

function consoleRows() {
  if (S.consoles.length < 2) return '';
  return `
    <section>
      <h2 class="section-title">Your consoles</h2>
      <div class="console-list">${S.consoles.map((c) => {
    const p = powerInfo(c.powerState);
    return `<button class="console-row" data-action="select-console" data-id="${esc(c.serverId)}" aria-pressed="${c.serverId === S.selectedId}">
          ${icons.console}
          <span class="grow"><span class="name">${esc(c.name)}</span><span class="sub">${esc(c.type)}</span></span>
          <span class="chip"><span class="dot ${p.tone}"></span>${esc(p.label)}</span>
        </button>`;
  }).join('')}</div>
    </section>`;
}

function recentChips() {
  const recents = (S.settings.recentConsoles || []).slice(0, 4);
  if (!recents.length) return '';
  return `
    <section>
      <h2 class="section-title">Recently connected</h2>
      <div class="chips">${recents.map((r) => {
    const live = S.consoles.find((c) => c.serverId === r.serverId);
    const attrs = live ? `data-action="select-console" data-id="${esc(r.serverId)}"` : 'disabled';
    return `<button class="chip btn" ${attrs} title="${live ? 'Select this console' : 'Not found on your account right now'}">${esc(r.name)} <b>${esc(relTime(r.lastConnected))}</b></button>`;
  }).join('')}</div>
    </section>`;
}

function moduleQuality() {
  const s = S.settings;
  return `
    <section class="module">
      <h3>${icons.bars} Stream quality</h3>
      <div class="field"><span>Resolution</span>${seg('quality', [['auto', 'Auto'], ['720p', '720p'], ['1080p', '1080p']], s.quality)}</div>
      <div class="field"><span>Max bitrate</span>${select('maxBitrateMbps', [[0, 'Auto'], [5, '5 Mbps'], [10, '10 Mbps'], [20, '20 Mbps'], [30, '30 Mbps']], s.maxBitrateMbps)}</div>
      <div class="kv"><span>Frame rate</span><b>Set by the console</b></div>
      <p class="tip small muted">These are requests. The console decides what it really sends, and the live readout shows the actual size and frame rate.</p>
    </section>`;
}

function moduleNetwork() {
  const conn = navigator.connection || {};
  const svc = S.serviceReachable;
  return `
    <section class="module">
      <h3>${icons.wifi} Network</h3>
      <div class="kv"><span>Internet</span><b><span class="dot ${S.online ? 'ok' : 'bad'}"></span> ${S.online ? 'Online' : 'Offline'}</b></div>
      ${conn.downlink ? `<div class="kv"><span>Estimated speed</span><b>${esc(conn.downlink)} Mbps</b></div>` : ''}
      <div class="kv"><span>Xbox service</span><b>${svc === null ? 'Not checked' : svc ? 'Reachable' : 'Unreachable'}</b></div>
      ${S.lastPath ? `<div class="kv"><span>Last connection</span><b>${esc(S.lastPath.label)}</b></div>` : ''}
    </section>`;
}

function moduleController() {
  const rows = S.pads.length
    ? S.pads.map((p) => `<div class="pad"><span class="dot ${p.standard ? 'ok' : 'warn'}"></span><div><b>${esc(padName(p.id))}</b><small>${p.standard ? 'Ready' : 'Unsupported button layout'}</small></div></div>`).join('')
    : `<p class="muted small">No controller detected. Connect one and press any button.</p>`;
  return `
    <section class="module">
      <h3>${icons.gamepad} Controller</h3>
      ${rows}
      <div class="kv"><span>Keyboard controls</span><b>${S.settings.keyboardAsGamepad ? 'On' : 'Off'}</b></div>
    </section>`;
}

function renderDashboard() {
  const c = selectedConsole();
  const p = c ? powerInfo(c.powerState) : null;
  const state = !c ? 'none' : p.tone === 'bad' ? 'off' : c.powerState === 'ConnectedStandby' ? 'sleep' : 'ready';
  const showHelp = S.consolesState === 'ready' && S.consoles.length === 0;
  return `
  <div class="dash">
    <div class="dash-main stagger">
      <section class="hero glass">
        ${lens(S.consolesState === 'loading' ? 'active' : state)}
        <div class="hero-body">${heroBody()}</div>
      </section>
      ${showHelp ? HELP_NO_CONSOLE : ''}
      ${consoleRows()}
      ${recentChips()}
    </div>
    <aside class="sheet glass rise">${moduleQuality()}${moduleNetwork()}${moduleController()}</aside>
  </div>`;
}

function stepList() {
  return CONNECT_STEPS.map(([k, label]) => `<li data-step="${k}" data-state="${S.connect.steps[k]}"><span class="mark">${icons.check}</span>${esc(label)}</li>`).join('');
}

function renderConnecting() {
  return `
  <section class="connecting">
    ${lens('active', true)}
    <h1>Connecting to ${esc(S.connect.name)}</h1>
    <ul class="steps" id="steps">${stepList()}</ul>
    <div class="actions"><button class="btn btn-ghost" data-action="cancel-connect">Cancel</button></div>
  </section>`;
}

function renderStream() {
  const r = S.stream.reconnecting;
  const quiet = S.stream.controls === 'hidden' ? ' quiet' : '';
  return `
  <div class="stream-ui${quiet}" id="stream-ui">
    <div class="hud glass${S.settings.showStats ? '' : ' off'}" id="hud" aria-label="Connection quality">
      <span class="q"><span class="dot" id="hud-dot"></span><span id="hud-q">Measuring</span></span>
      <span class="sep"></span>
      <span>Ping <b id="hud-ping">\u2014</b></span>
      <span>Buffer <b id="hud-buf">\u2014</b></span>
      <span class="sep"></span>
      <span><b id="hud-fps">\u2014</b> fps</span>
      <span><b id="hud-rate">\u2014</b></span>
      <span class="sep"></span>
      <span id="hud-res">\u2014</span>
      <span id="hud-dec"></span>
      <span class="sep"></span>
      <span id="hud-path">\u2014</span>
    </div>
    <div class="dock glass" id="dock">
      <button class="btn btn-icon" data-action="guide" title="Xbox button (N)" aria-label="Xbox button">${icons.guide}</button>
      <span class="gap"></span>
      <button class="btn btn-icon${S.settings.showStats ? ' on' : ''}" data-action="toggle-stats" id="btn-stats" title="Connection readout (\`)" aria-label="Toggle connection readout">${icons.bars}</button>
      <button class="btn btn-icon" data-action="toggle-fullscreen" id="btn-fs" title="Fullscreen (F11)" aria-label="Toggle fullscreen">${S.fullscreen ? icons.compress : icons.expand}</button>
      <button class="btn btn-icon" data-action="hide-controls" title="Hide controls (H)" aria-label="Hide controls">${icons.eyeOff}</button>
      <span class="gap"></span>
      <button class="btn btn-icon btn-danger" data-action="disconnect" title="Disconnect" aria-label="Disconnect">${icons.power}</button>
    </div>
    ${r ? `<div class="reconnect glass" role="alert">
      <div class="spinner"></div>
      <h2>Reconnecting to ${esc(S.connect.name)}</h2>
      <p>Attempt ${r.attempt} of ${MAX_RECONNECTS}</p>
      <div class="actions"><button class="btn btn-ghost" data-action="disconnect">Stop</button></div>
    </div>` : ''}
  </div>`;
}

function renderError() {
  const e = S.error || { message: 'Something went wrong.' };
  return `
  <section class="center panel glass rise">
    <div class="badge-big bad">${icons.alert}</div>
    <h1>${esc(e.title || 'Couldn\u2019t connect')}</h1>
    <p>${esc(e.message)}</p>
    ${e.hint ? `<p class="small">${esc(e.hint)}</p>` : ''}
    <div class="actions">
      <button class="btn btn-primary" data-action="retry">Try again</button>
      <button class="btn" data-action="back">Back to dashboard</button>
    </div>
    <details class="diag">
      <summary>Technical details</summary>
      <pre class="selectable" id="diag-log">Loading\u2026</pre>
      <div class="actions"><button class="btn btn-sm" data-action="copy-diag">${icons.copy} Copy diagnostics</button></div>
    </details>
  </section>`;
}

const RENDER = { boot: renderBoot, signin: renderSignIn, dashboard: renderDashboard, connecting: renderConnecting, stream: renderStream, error: renderError };

function renderTopbar() {
  const el = $('#topbar-actions');
  const name = S.auth.profile && S.auth.profile.name;
  const chip = S.auth.signedIn && (S.screen === 'dashboard' || S.screen === 'error') && name
    ? `<span class="chip">${icons.user}<b>${esc(name)}</b></span>` : '';
  const gear = S.screen !== 'stream' && S.screen !== 'boot'
    ? `<button class="btn btn-icon btn-ghost" data-action="open-settings" aria-label="Settings" title="Settings">${icons.sliders}</button>` : '';
  el.innerHTML = chip + gear;
}

function render() {
  const view = $('#view');
  const changed = lastScreen !== S.screen;
  lastScreen = S.screen;
  document.body.dataset.screen = S.screen;
  document.body.dataset.aspect = (S.settings && S.settings.aspect) || 'contain';
  document.body.classList.toggle('is-fullscreen', S.fullscreen);
  view.classList.toggle('enter', changed); // entrance animation only when the screen itself changes
  view.innerHTML = RENDER[S.screen]();
  renderTopbar();
  if (S.screen === 'error') fillDiagnostics();
  if (S.screen === 'stream') { if (S.stream.stats) updateHud(S.stream.stats); wakeUi(); }
  if (S.drawer) renderDrawer();
}

// ---------------------------------------------------------------------------------------------
// Settings drawer
// ---------------------------------------------------------------------------------------------

function renderDrawer() {
  const s = S.settings;
  const name = S.auth.profile && S.auth.profile.name;
  const drawer = $('#drawer');
  drawer.innerHTML = `
    <div class="drawer-head"><h2>Settings</h2><button class="btn btn-icon btn-ghost" data-action="close-settings" aria-label="Close settings">${icons.close}</button></div>

    <section class="module">
      <h3>${icons.bars} Video</h3>
      <div class="field"><span>Resolution</span>${seg('quality', [['auto', 'Auto'], ['720p', '720p'], ['1080p', '1080p']], s.quality)}</div>
      <div class="field"><span>Max bitrate</span>${select('maxBitrateMbps', [[0, 'Auto'], [5, '5 Mbps'], [10, '10 Mbps'], [20, '20 Mbps'], [30, '30 Mbps']], s.maxBitrateMbps)}</div>
      <div class="field"><span>Picture</span>${seg('aspect', [['contain', 'Fit'], ['cover', 'Fill'], ['fill', 'Stretch']], s.aspect)}</div>
      <div class="field"><span>Connection readout</span>${sw('showStats', s.showStats, 'Show connection readout')}</div>
      <div class="field"><span>Hide controls when idle</span>${sw('autoHideControls', s.autoHideControls, 'Hide controls when idle')}</div>
      <p class="tip">Resolution and bitrate apply to the next connection. The console decides the frame rate.</p>
    </section>

    <section class="module">
      <h3>${icons.keyboard} Controls</h3>
      <div class="field"><span>Use keyboard as a controller</span>${sw('keyboardAsGamepad', s.keyboardAsGamepad, 'Use keyboard as a controller')}</div>
      <div class="field"><span>Stick dead zone</span><input type="range" min="0" max="30" step="1" value="${Math.round(s.deadzone * 100)}" data-range="deadzone" aria-label="Stick dead zone"></div>
      <dl class="legend">${KEY_LEGEND.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      <p class="tip">Controller vibration is not passed through yet.</p>
    </section>

    <section class="module">
      <h3>${icons.wifi} Connection</h3>
      <div class="field"><span>Reconnect automatically</span>${sw('autoReconnect', s.autoReconnect, 'Reconnect automatically')}</div>
    </section>

    <section class="module">
      <h3>${icons.user} Account</h3>
      ${S.auth.signedIn
    ? `<div class="kv"><span>Signed in as</span><b>${esc(name || 'Microsoft account')}</b></div><div class="field"><span></span><button class="btn btn-sm" data-action="sign-out">Sign out</button></div>`
    : '<p class="muted small">You are not signed in.</p>'}
      <div class="field stack"><span>Azure client ID (advanced)</span><input type="text" id="client-id" value="${esc(s.clientId)}" placeholder="Leave empty for the built-in ID" spellcheck="false" aria-label="Azure client ID"></div>
      <div class="field"><span class="tip">Used for the next sign-in.</span><button class="btn btn-sm" data-action="save-client-id">Save</button></div>
    </section>

    <section class="module">
      <h3>${icons.copy} Support</h3>
      <div class="field"><span>Copy a redacted log for bug reports</span><button class="btn btn-sm" data-action="copy-diag">Copy</button></div>
      <p class="tip">XboxLink ${esc(S.version)}. Unofficial: not affiliated with Microsoft or Xbox. It uses an undocumented service that can change without notice.</p>
    </section>`;
}

function setDrawer(open) {
  S.drawer = open;
  $('#drawer').classList.toggle('open', open);
  $('#scrim').classList.toggle('open', open);
  if (open) renderDrawer();
}

async function updateSetting(key, value) {
  S.settings = { ...S.settings, [key]: value };
  document.body.dataset.aspect = S.settings.aspect;
  try {
    const res = await api.updateSettings({ [key]: value });
    S.settings = res.settings;
  } catch (e) {
    toast(e.message);
  }
  document.body.dataset.aspect = S.settings.aspect;
  if (S.screen === 'dashboard') render();
  else if (S.screen === 'stream') syncStreamSettings();
  if (S.drawer) renderDrawer();
}

// ---------------------------------------------------------------------------------------------
// Toasts, diagnostics
// ---------------------------------------------------------------------------------------------

function toast(message, ms = 2600) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

async function buildDiagnostics() {
  let main = '(app log unavailable)';
  try { main = await api.dumpLog(); } catch { /* keep default */ }
  const err = S.error ? `${S.error.code || ''} ${S.error.message}` : '(none)';
  return [
    `XboxLink ${S.version}`, navigator.userAgent, `Last error: ${err}`,
    '--- app log (redacted) ---', main, '--- stream trace ---', (S.lastTrace || []).join('\n') || '(none)',
  ].join('\n');
}

async function fillDiagnostics() {
  const text = await buildDiagnostics();
  const pre = $('#diag-log');
  if (pre) pre.textContent = text.split('\n').slice(-40).join('\n');
}

// ---------------------------------------------------------------------------------------------
// Account and consoles
// ---------------------------------------------------------------------------------------------

async function signIn() {
  S.signingIn = true;
  S.signinError = null;
  render();
  try {
    S.auth = await api.signIn();
    S.deviceCode = null;
    S.signingIn = false;
    S.screen = 'dashboard';
    render();
    loadConsoles();
  } catch (e) {
    S.deviceCode = null;
    S.signingIn = false;
    S.signinError = e.code === 'CANCELLED' ? null : { message: e.message, hint: e.hint };
    S.screen = 'signin';
    render();
  }
}

const AUTH_CODES = new Set(['SESSION_EXPIRED', 'NOT_SIGNED_IN', 'STREAM_AUTH']);

async function loadConsoles() {
  S.consolesState = 'loading';
  if (S.screen === 'dashboard') render();
  try {
    S.consoles = await api.listConsoles();
    S.consolesState = 'ready';
    S.serviceReachable = true;
    pickDefaultConsole();
  } catch (e) {
    if (AUTH_CODES.has(e.code)) {
      S.auth = { ...S.auth, signedIn: false };
      S.signinError = { message: e.message, hint: e.hint };
      S.screen = 'signin';
      render();
      return;
    }
    S.consolesState = 'error';
    S.consolesError = { message: e.message, hint: e.hint };
    S.serviceReachable = e.code === 'NETWORK' ? false : S.serviceReachable;
  }
  if (S.screen === 'dashboard') render();
}

// ---------------------------------------------------------------------------------------------
// Connecting and streaming
// ---------------------------------------------------------------------------------------------

function onStep(step) {
  if (S.screen !== 'connecting') return;
  S.connect.steps = advanceSteps(S.connect.steps, step);
  const list = $('#steps');
  if (list) list.innerHTML = stepList();
}

function onSessionState({ step }) {
  if (S.screen !== 'connecting') return;
  if (step === 'requesting' || step === 'waking') onStep(step);
  if (step === 'provisioned') onStep('negotiating');
}

async function openStream(c) {
  const conn = new StreamConnection({
    api,
    protocol: S.protocol,
    settings: S.settings,
    video: $('#screen'),
    viewport: { width: Math.round(innerWidth * devicePixelRatio), height: Math.round(innerHeight * devicePixelRatio) },
  });
  S.stream.conn = conn;
  conn.on('step', ({ step }) => onStep(step));
  conn.on('stats', onStats);
  conn.on('failed', (err) => onDrop(err));
  conn.on('stalled', () => onDrop(Object.assign(new Error('The picture froze and did not recover.'), { code: 'STALLED', hint: '' })));
  await conn.start({ serverId: c.serverId, name: c.name, type: c.type });
  return conn;
}

function startInput(conn) {
  input.onFrames = (frames) => conn.sendGamepad(frames);
  input.start();
}

async function connectTo(c) {
  const gen = ++streamGen;
  S.connect = { name: c.name, serverId: c.serverId, type: c.type, steps: initialSteps(), cancelled: false };
  S.stream = freshStream();
  S.error = null;
  S.screen = 'connecting';
  render();
  try {
    const conn = await openStream(c);
    if (gen !== streamGen) { await conn.stop(); return; }
    S.lastTrace = conn.trace;
    S.screen = 'stream';
    render();
    startInput(conn);
    api.listConsoles().then((list) => { S.consoles = list; }).catch(() => {});
  } catch (e) {
    if (gen !== streamGen || e.code === 'CANCELLED') return;
    if (S.stream.conn) S.lastTrace = S.stream.conn.trace;
    showError(e, 'Couldn\u2019t connect');
  }
}

async function cancelConnect() {
  streamGen++;
  S.connect.cancelled = true;
  api.cancelSession().catch(() => {});
  if (S.stream.conn) S.stream.conn.stop({ endSession: false }).catch(() => {});
  S.screen = 'dashboard';
  render();
  loadConsoles();
}

function onStats(stats) {
  S.stream.stats = stats;
  if (stats.path && stats.path.kind !== 'unknown') S.lastPath = stats.path;
  const now = performance.now();
  if (!S.stream.healthySince) S.stream.healthySince = now;
  if (now - S.stream.healthySince > 30000) S.stream.attempts = 0; // a long healthy spell resets the retry budget
  updateHud(stats);
}

function onDrop(err) {
  if (S.screen !== 'stream' || S.stream.ending || S.stream.reconnecting) return;
  S.stream.healthySince = 0;
  if (S.settings.autoReconnect && S.stream.attempts < MAX_RECONNECTS) reconnect(err);
  else endWithError(err);
}

async function reconnect(cause) {
  const gen = streamGen;
  const c = { serverId: S.connect.serverId, name: S.connect.name, type: S.connect.type };
  S.stream.attempts += 1;
  S.stream.reconnecting = { attempt: S.stream.attempts };
  input.stop();
  const old = S.stream.conn;
  render();
  if (old) { await old.stop({ endSession: true }); S.lastTrace = old.trace; }
  await sleep(S.stream.attempts === 1 ? 800 : 2500);
  if (gen !== streamGen) return;
  try {
    const conn = await openStream(c);
    if (gen !== streamGen) { await conn.stop(); return; }
    S.stream.reconnecting = null;
    S.stream.stats = null;
    S.lastTrace = conn.trace;
    render();
    startInput(conn);
    toast('Reconnected');
  } catch (e) {
    if (gen !== streamGen || e.code === 'CANCELLED') return;
    S.stream.reconnecting = null;
    if (S.stream.attempts < MAX_RECONNECTS) { reconnect(e); return; }
    showError(e, 'Connection lost');
  }
}

async function endWithError(err) {
  streamGen++;
  S.stream.ending = true;
  input.stop();
  const conn = S.stream.conn;
  if (conn) { S.lastTrace = conn.trace; await conn.stop({ endSession: true }); }
  showError(err, 'Connection lost');
}

async function disconnect() {
  streamGen++;
  S.stream.ending = true;
  clearTimeout(idleTimer);
  document.body.classList.remove('idle-cursor');
  input.stop();
  const conn = S.stream.conn;
  S.stream = freshStream();
  S.screen = 'dashboard';
  render();
  if (S.fullscreen) api.setFullscreen(false).catch(() => {});
  if (conn) { S.lastTrace = conn.trace; await conn.stop({ endSession: true }); }
  loadConsoles();
}

function showError(err, title) {
  S.stream = freshStream();
  clearTimeout(idleTimer);
  document.body.classList.remove('idle-cursor');
  if (AUTH_CODES.has(err.code)) {
    S.auth = { ...S.auth, signedIn: false };
    S.signinError = { message: err.message, hint: err.hint };
    S.screen = 'signin';
  } else {
    S.error = { title, code: err.code, message: err.message || 'Something went wrong.', hint: err.hint || '' };
    S.screen = 'error';
  }
  if (S.fullscreen) api.setFullscreen(false).catch(() => {});
  render();
}

// ---------------------------------------------------------------------------------------------
// Streaming UI: readout, idle, shortcuts
// ---------------------------------------------------------------------------------------------

function updateHud(s) {
  const set = (id, text) => { const el = $(id); if (el && el.textContent !== text) el.textContent = text; };
  const dot = $('#hud-dot');
  if (dot) dot.className = `dot ${{ excellent: 'ok', good: 'ok', fair: 'warn', poor: 'bad' }[s.quality] || ''}`;
  set('#hud-q', QUALITY_LABEL[s.quality] || 'Measuring');
  set('#hud-ping', fmtMs(s.rttMs));
  set('#hud-buf', fmtMs(s.jitterBufferMs));
  set('#hud-fps', s.fps == null ? '\u2014' : String(s.fps));
  set('#hud-rate', fmtMbps(s.bitrateKbps));
  set('#hud-res', s.width ? `${s.width}\u00d7${s.height}` : '\u2014');
  set('#hud-dec', s.hardwareDecode === true ? 'Hardware decode' : s.hardwareDecode === false ? 'Software decode' : '');
  set('#hud-path', s.path.label);
}

function syncStreamSettings() {
  const hud = $('#hud');
  if (hud) hud.classList.toggle('off', !S.settings.showStats);
  const btn = $('#btn-stats');
  if (btn) btn.classList.toggle('on', S.settings.showStats);
}

function wakeUi() {
  const ui = $('#stream-ui');
  if (!ui) return;
  document.body.classList.remove('idle-cursor');
  if (S.stream.controls === 'auto') ui.classList.remove('quiet');
  clearTimeout(idleTimer);
  if (S.stream.controls === 'hidden' || S.settings.autoHideControls) {
    idleTimer = setTimeout(() => {
      const el = $('#stream-ui');
      if (!el || S.stream.reconnecting) return;
      el.classList.add('quiet');
      document.body.classList.add('idle-cursor');
    }, 3000);
  }
}

function toggleControls() {
  const hide = S.stream.controls !== 'hidden';
  S.stream.controls = hide ? 'hidden' : 'auto';
  const ui = $('#stream-ui');
  if (ui) ui.classList.toggle('quiet', hide);
  toast(hide ? 'Controls hidden. Press H to bring them back.' : 'Controls shown', 2200);
  if (!hide) wakeUi();
}

async function toggleFullscreen() {
  try { S.fullscreen = await api.setFullscreen(!S.fullscreen); } catch (e) { toast(e.message); }
  document.body.classList.toggle('is-fullscreen', S.fullscreen);
  const btn = $('#btn-fs');
  if (btn) btn.innerHTML = S.fullscreen ? icons.compress : icons.expand;
}

function onKeyDown(e) {
  if (e.key === 'Escape') {
    if (S.drawer) { setDrawer(false); return; }
    if (S.screen === 'stream') {
      if (S.fullscreen) toggleFullscreen();
      else { S.stream.controls = 'auto'; wakeUi(); }
    }
    return;
  }
  if (S.screen !== 'stream' || e.target.closest('input, select, textarea')) return;
  if (e.code === 'KeyH') { e.preventDefault(); toggleControls(); }
  else if (e.code === 'Backquote') { e.preventDefault(); updateSetting('showStats', !S.settings.showStats); }
}

// ---------------------------------------------------------------------------------------------
// Actions (event delegation)
// ---------------------------------------------------------------------------------------------

const ACTIONS = {
  'sign-in': () => signIn(),
  'cancel-signin': () => { api.cancelSignIn().catch(() => {}); },
  'open-verify': () => { if (S.deviceCode) api.openExternal(S.deviceCode.verificationUri).catch((e) => toast(e.message)); },
  'copy-code': async () => { if (S.deviceCode) { await api.copy(S.deviceCode.userCode).catch(() => {}); toast('Code copied'); } },
  refresh: () => loadConsoles(),
  'select-console': (el) => { S.selectedId = el.dataset.id; render(); },
  connect: () => { const c = selectedConsole(); if (c) connectTo(c); },
  'cancel-connect': () => cancelConnect(),
  retry: () => {
    const c = selectedConsole() || (S.connect.serverId ? { serverId: S.connect.serverId, name: S.connect.name, type: S.connect.type } : null);
    if (c) connectTo(c); else { S.screen = 'dashboard'; render(); loadConsoles(); }
  },
  back: () => { S.error = null; S.screen = 'dashboard'; render(); loadConsoles(); },
  disconnect: () => disconnect(),
  guide: () => { if (input) input.pressVirtual(BUTTON.Nexus); },
  'toggle-stats': () => updateSetting('showStats', !S.settings.showStats),
  'toggle-fullscreen': () => toggleFullscreen(),
  'hide-controls': () => toggleControls(),
  'open-settings': () => setDrawer(true),
  'close-settings': () => setDrawer(false),
  'sign-out': async () => {
    try { S.auth = await api.signOut(); } catch (e) { toast(e.message); return; }
    S.consoles = []; S.consolesState = 'idle'; setDrawer(false);
    S.screen = 'signin'; render();
  },
  'save-client-id': async () => {
    const value = ($('#client-id').value || '').trim();
    const res = await api.updateSettings({ clientId: value }).catch((e) => ({ error: e }));
    if (res.error) { toast(res.error.message); return; }
    if (res.rejected && res.rejected.includes('clientId')) { toast('That does not look like a client ID (a GUID).'); return; }
    S.settings = res.settings;
    toast(value ? 'Saved. Used for the next sign-in.' : 'Using the built-in client ID.');
  },
  'copy-diag': async () => { await api.copy(await buildDiagnostics()).catch(() => {}); toast('Diagnostics copied'); },
  set: (el) => {
    const { key, value, type } = el.dataset;
    updateSetting(key, type === 'number' ? Number(value) : value);
  },
  toggle: (el) => updateSetting(el.dataset.key, !S.settings[el.dataset.key]),
};

function bindEvents() {
  document.addEventListener('click', (e) => {
    const el = e.target.closest('[data-action]');
    if (!el || el.disabled) return;
    const fn = ACTIONS[el.dataset.action];
    if (fn) fn(el, e);
    if (S.screen === 'stream' && document.activeElement === el) el.blur();
  });
  document.addEventListener('change', (e) => {
    const el = e.target.closest('[data-setting]');
    if (el) updateSetting(el.dataset.setting, el.dataset.type === 'number' ? Number(el.value) : el.value);
    const range = e.target.closest('[data-range]');
    if (range) updateSetting(range.dataset.range, Number(range.value) / 100);
  });
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('mousemove', () => { if (S.screen === 'stream') wakeUi(); });
  $('#scrim').addEventListener('click', () => setDrawer(false));
  window.addEventListener('online', () => { S.online = true; if (S.screen === 'dashboard') render(); });
  window.addEventListener('offline', () => { S.online = false; if (S.screen === 'dashboard') render(); });
}

// ---------------------------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------------------------

async function boot() {
  render();
  bindEvents();
  try {
    const st = await api.getState();
    S.version = st.version;
    S.protocol = st.protocol;
    S.settings = st.settings;
    S.auth = st.auth;
    S.fullscreen = st.fullscreen;
  } catch (e) {
    S.settings = { aspect: 'contain', showStats: true, autoHideControls: true, keyboardAsGamepad: true, deadzone: 0.1, autoReconnect: true, quality: 'auto', maxBitrateMbps: 0, recentConsoles: [], clientId: '' };
    S.error = { title: 'XboxLink could not start', code: e.code, message: e.message, hint: e.hint || 'Start XboxLink as the desktop app.' };
    S.screen = 'error';
    render();
    return;
  }

  input = new InputManager({
    getSettings: () => S.settings,
    onFrames: () => {},
    onPads: (pads) => {
      const before = S.pads.length;
      S.pads = pads;
      if (S.screen === 'dashboard') render();
      if (pads.length > before && S.screen !== 'boot') toast('Controller connected');
    },
  });
  input.watchPads();

  api.on('auth:device-code', (info) => { S.deviceCode = info; if (S.screen === 'signin') render(); });
  api.on('auth:state', (snap) => { S.auth = snap; renderTopbar(); });
  api.on('session:state', onSessionState);
  api.on('window:fullscreen', (flag) => {
    S.fullscreen = flag;
    document.body.classList.toggle('is-fullscreen', flag);
    const btn = $('#btn-fs');
    if (btn) btn.innerHTML = flag ? icons.compress : icons.expand;
  });

  S.screen = S.auth.signedIn ? 'dashboard' : 'signin';
  render();
  if (S.auth.signedIn) loadConsoles();
}

boot();
