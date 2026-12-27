# Notes for Claude Code (or any agent) working on XboxLink

## Latest evidence
A real run of 0.1.0 on Windows (diagnostics log, 2026-12-21) got through sign-in, the token chain, the console list
and `play` (HTTP 202), then failed on a session path returned without a leading slash. Fixed in 0.1.1
(`normalizeSessionPath`). A second run (0.1.1) also got through provisioning, configuration, SDP offer/answer and session delete, then stalled at
the ICE poll (HTTP 200 every poll, nothing recognised). 0.1.2 adds `messageType` to ICE messages (Recalled, unconfirmed),
reads any reply shape and carries on without remote candidates. A third run (0.1.2) showed the console's agent failing the ICE step (`AgentCommandError`, `PerformIceExchangeV1Command`)
right after our candidates arrived; 0.1.3 sends each candidate as a JSON text, the form a second client documents. If it
still fails, compare the ICE POST body byte for byte with a working client (key order, field set, `a=` prefix, end
marker). The fourth run (0.1.3) got ICE connected, channels open and the handshake acknowledged, then no picture (NO_VIDEO).
0.1.4 detects frames from decoder counters and logs packets/frames/decoder; read the `rx video ...` trace lines first: no
packets means the console is not sending, packets without decoded frames means a decode problem. Nothing after that has
been seen on a real console. The log now includes the
service's short reply for HTTP errors and for play / state / configuration, so the next diagnostics will show it.

## Situation
XboxLink streams a person's own Xbox to Windows through Microsoft's undocumented, cloud-brokered "xHome" service,
the same way Greenlight and other open-source clients do. This codebase was written in a sandbox with **no Windows, no
Xbox and no network for build tools**. It has never been run in Electron or against a real console. Your job on the
person's PC is to close that gap honestly.

## Rules
- Never fake a connection, a video, a latency figure or a console. If something cannot work, show the real error.
- Do not invent protocol details. Compare against the reference clients (read their source, MIT): `xbox-xcloud-player`
  and Greenlight (`unknownskl/*`), plus any others you can fetch. When you change a value, say where it came from and
  update the provenance table in `VERIFY.md`.
- Protocol constants live in `src/shared/protocol.json`; message builders in `src/renderer/stream/protocol.js`; packet
  layout in `src/renderer/stream/packet.js`. Prefer editing these over touching flow code.
- Tokens must never reach the renderer or the logs. `src/main/logger.js` redacts; keep it that way.
- No runtime dependencies. Keep it that way unless there is a strong reason.

## Do this first
1. `npm install` then `npm test` (59 Node tests must pass) and, if you add Playwright, `npm run check:browser`.
2. `npm start`. Work through the "First-run checklist" in `VERIFY.md` with the person's console, one step at a time.
   Dev tools: Ctrl+Shift+I (only when not packaged). The app log is `Settings → Support → Copy`.
3. When a step fails, find which row of the matrix it is, compare with the reference source, fix, and add a test that
   encodes what you learned (extend `testlib/mock-xhome.js` or `tools/preview/mock-console.js` so the fake behaves like
   the real thing did).
4. Then: `npm run dist` and check `release/XboxLink-portable.exe` runs by double-click on a clean user profile.

## Known gaps worth doing next (in this order)
1. Make the real connection work (the checklist).
2. Video-frame acknowledgements (input-channel "Metadata" reports) if long sessions degrade.
3. The `/connect` step some clients send, if sessions stall at "negotiating".
4. Rumble: parse the vibration report and call `gamepad.vibrationActuator.playEffect('dual-rumble', …)`.
5. Mouse reports, more than one controller, microphone/chat.
6. Code signing for the EXE, auto-update.

## Layout
`src/main` (Node, CommonJS): `auth.js` token chain, `xhome.js` REST client, `store.js` settings + DPAPI secrets,
`main.js` window + IPC. `src/renderer` (ES modules, no bundler): `app.js` screens and flows, `stream/*` WebRTC.
`tools/ui-preview.mjs` runs the real UI against a fake console in any browser, handy for design work.

## Gates before saying "done"
`npm test` green, `npm run check:browser` green, the checklist in `VERIFY.md` completed on a real console, and the
README "Status" table updated to say what was actually observed.
