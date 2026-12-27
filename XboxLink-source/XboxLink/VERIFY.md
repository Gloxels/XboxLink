# What is verified, what is recalled, and how to test it on your Xbox

The Xbox streaming protocol is not documented by Microsoft. XboxLink follows what open-source clients have worked out.
This file says, item by item, how much trust each piece deserves, so that the first real test is quick to debug.

**Provenance labels**

- **Cross-checked**: stated in the docs or issue records of at least one independent open-source client I read while
  building this (Relay, Kite, RemoteDeck, greenlight-rs, seriousx, a Switch client). Several of those projects say they
  tested against real consoles; I could not confirm that independently.
- **Recalled**: reconstructed from my memory of the `xbox-xcloud-player` / Greenlight source (MIT), not re-read while
  building. These are the likeliest places for a mismatch.
- **Observed**: the call returned a success status from the real service in a log from a real run on a
  Windows PC (2026-12-21, XboxLink 0.1.0). This proves the request was accepted and the reply was usable, not that
  everything after it works.
- **Standard**: a documented public standard (OAuth device flow, WebRTC, SDP), implemented as specified.
- **Mine**: a design choice of XboxLink.

## Protocol matrix

| Item | Value in XboxLink | Provenance | Where | If it is wrong you will see |
|---|---|---|---|---|
| Sign-in | OAuth device-code flow, scope `xboxlive.signin openid profile offline_access` | **Observed** (code issued, approval polled, token returned), Cross-checked, Standard | `auth.js` | "Could not start sign-in" |
| Public client ID | community-shared `1f907974-…` | **Observed** (accepted by Microsoft), Cross-checked | `auth.js` | `AADSTS…` text in the error |
| Xbox Live token | `user.auth.xboxlive.com/user/authenticate`, `RpsTicket: "d=<token>"` | **Observed** (HTTP 200), Standard | `auth.js` | "Xbox Live sign-in failed (HTTP …)" |
| XSTS token | relying party `http://gssv.xboxlive.com/` | **Observed** (HTTP 200), Cross-checked | `auth.js` | XSTS message / "Xbox authorization failed" |
| Streaming login | `POST xhome.gssv-play-prod.xboxlive.com/v2/login/user` `{token, offeringId:"xhome"}` → `gsToken` + region `baseUri` | **Observed** (HTTP 200, a region such as WestUS2 returned), Cross-checked | `auth.js` | "The Xbox streaming service refused sign-in" |
| `x-gssv-client: XboxComBrowser` | sent on login and REST calls | Recalled; **accepted** by login, console list and play | `protocol.json` | 401/403 from the service |
| Console list | `GET {baseUri}/v6/servers/home` | **Observed** (v6 returned 200); the fallback to v5 and v4 is Mine | `xhome.js` | "No Xbox found" with consoles that do exist |
| Start session | `POST {baseUri}/v5/sessions/home/play` | **Observed**: the real service accepted the request and body (HTTP 202) | `xhome.js`, `protocol.json › play` | HTTP 4xx on play |
| Session path shape | the reply gives `v5/sessions/home/<id>` with **no leading slash**; XboxLink normalises it | **Observed**: version 0.1.0 glued it onto the host (`…xboxlive.comv5`); fixed in 0.1.1 and covered by tests | `xhome.js › normalizeSessionPath` | "Could not reach …comv5" |
| Provisioning | poll `…/state` until `Provisioned` | **Observed** (Provisioning → Provisioned in about a second; replies also carry `detailedSessionState` and `errorDetails`) | `xhome.js` | wake-up guidance after 90 s |
| Session configuration | `GET …/configuration` → `keepAlivePulseInSeconds` (300), `serverDetails` with `iceExchangePath` and `stunServerAddresses` (`stun:relay.communication.microsoft.com:3478`) | **Observed** | `xhome.js` | log line only |
| SDP exchange | `POST …/sdp` with the offer; answer read by polling `GET …/sdp`; 204 = not ready | **Observed** (POST 202, GET 204 then 200; the answer applied and audio + video tracks arrived) | `xhome.js` | "did not answer the SDP exchange" |
| SDP body | `{messageType:"offer", sdp, configuration:{…}}` | **Observed**: accepted, and the console answered |  `protocol.json › sdpConfiguration` | "console rejected the connection offer" |
| ICE exchange | `POST {candidates:[…]}`, then poll `GET …/ice` | Cross-checked (a second client's decision record says it was confirmed on a real console). **Observed**: the POST is accepted (202), but when each entry was an object the console's own agent then failed (see the next row) | `xhome.js` | the console's error text is shown |
| Candidate message | each entry is a JSON **text** of `{candidate, sdpMid, sdpMLineIndex, usernameFragment}` exactly as `RTCIceCandidate.toJSON()` gives it: no `a=` prefix, numeric line index, no end marker (0.1.3). Versions 0.1.0 to 0.1.2 sent objects | Cross-checked; the old object form is **Observed** to fail | `protocol.json › ice`, `stream/sdp.js` | `ICE_REJECTED` with the console's message |
| Console error reply | `{"exchangeResponse":null,"errorDetails":{"code":"AgentCommandError","message":"Agent : -2147024322 : class Network::PerformIceExchangeV1Command failed. : State ServerIceExchangeCommandSent"}}`, about 130 ms after our ICE message | **Observed** (0.1.2 log) | `xhome.js` | shown on the error screen |
| REST keepalive | `POST …/keepalive`; a rejection after setup is expected | Cross-checked (behaviour); the error string `SessionInUnexpectedState` is Recalled | `xhome.js` | log line only |
| Media | H.264 video, audio, DTLS-SRTP, 25 s connect allowance | **Observed**: ICE connected within about 10 ms of exchanging candidates, tracks announced; whether video flows is **not yet known** (see the fourth run) | `connection.js` | "did not connect in time" |
| mDNS off | `WebRtcHideLocalIpsWithMdns` disabled so LAN addresses are real | Standard Chromium behaviour; Mine | `main.js` | works over internet only, not LAN |
| Data channels | `chat`, `control`, `input`, `message` in that order, with protocol strings, no fixed ids | **Observed**: all four opened at once; the console closes `chat` straight away (as another client also reports) | `protocol.json › channels` | channels open but the console stays silent |
| Handshake order | `Handshake` on message channel → `HandshakeAck` → control auth + gamepad announce, input metadata, six config messages | **Observed**: `HandshakeAck` arrived 0.36 s after the handshake; the console then sent `titleinfo` and `showtitledefault` | `connection.js` | no `HandshakeAck` in the trace |
| Handshake JSON | `{type:"Handshake", version:"messageV1", id, cv}` with an empty `cv` | **Observed** (acknowledged). A captured session from another client uses `cv:"0"` | `stream/protocol.js` | no `HandshakeAck` |
| Control auth | `{message:"authorizationRequest", accessKey:"4BDB3609-…"}` | Cross-checked against a captured session log from another client (identical text). The console sent no explicit reply that we can see | `protocol.json › handshake` | video never starts / session closes |
| Gamepad announce | `{message:"gamepadChanged", gamepadIndex:0, wasAdded:true}` | Cross-checked against the same captured log (identical; that client sends one) | `stream/protocol.js` | controller ignored |
| Config messages | six `Message` objects: systemUi, clientAppInstallId, orientation, touchInput, deviceCapabilities, dimensions | Cross-checked (count; the dimensions payload matches the captured log field for field). The console sent no `TransactionComplete` replies that we saw, unknown whether it should | `stream/protocol.js` | wrong resolution / no picture |
| Keyframe request | `{message:"videoKeyframeRequested", ifrRequested:true}`; from 0.1.4: at once after the handshake, every second until a frame has been decoded, then every 5 s | Cross-checked (the captured log shows the same text, sent about once a second until video began about 3 s later) | `stream/protocol.js` | frozen or missing picture |
| Input packet | `u16 type, u32 seq, f64 ts, u8 count, 23-byte frames`, little-endian, Y axis inverted, 15-byte client metadata | Cross-checked (second implementation's README) | `stream/packet.js` | controller does nothing |
| Report type values | Gamepad = 2, ClientMetadata = 8 | **Recalled** | `stream/packet.js` | controller does nothing |
| Button bits | A=16 B=32 X=64 Y=128, D-pad 256…2048, bumpers 4096/8192, sticks 16384/32768, Menu 4, View 8, Nexus 2 | **Recalled** | `stream/packet.js` | wrong buttons fire |
| Physicality masks | both 0 | **Recalled** | `stream/input.js` | controller ignored while keyboard works |
| Video frame acks (Metadata reports) | not sent | Mine; other clients' behaviour unknown | — | stutter / quality drops after minutes |
| `/connect` "console transfer" step | not sent | Mixed: some clients list it, others do not | — | session stays at "negotiating" |
| Rumble | not implemented | — | — | no vibration |

Everything in `protocol.json` can be overridden at run time with `%APPDATA%\XboxLink\protocol-override.json`.
Message and packet *builders* live in `src/renderer/stream/protocol.js` and `packet.js`.

## First-run checklist

Run XboxLink from source (`npm start`) the first time so the console shows live logs, and open the log with
**Ctrl+Shift+I** (dev tools are available only when not packaged). Each step names what a failure means.

Steps 1 to 3, and the SDP answer in step 4, were observed working in real runs (0.1.0 and 0.1.1). The ICE
exchange is where 0.1.1 and 0.1.2 stopped (the console's agent reported an error); 0.1.3 changes the candidate
format. Everything after it is still unconfirmed on a real console.

1. **Sign in.** The code appears, you approve it, the dashboard opens. Failure here is Microsoft or the XSTS/streaming
   login (rows 1 to 5 of the matrix). The error text names the step.
2. **Console appears** with the right name and power state. If the list is empty but the Xbox app shows the console,
   the list endpoint or token differs from what is assumed.
3. **Connect → "Waking your console" → "Negotiating the connection".** Failing at *Requesting a session* means the
   `play` body (Recalled). Failing at *Waking* means console settings (see README) or DNS.
4. **"Opening the video link"** must pass. This is DTLS/ICE. If it times out, check that the log line from
   `connection` says candidates were both sent and received; then check firewall / VPN / Wi-Fi isolation.
   Over a VPN, expect it to fail.
5. **"Waiting for the first frame"** must pass. If the trace shows channels open but no `HandshakeAck`, the handshake
   JSON, protocol strings or access key differ from the reference. Diff them against `xbox-xcloud-player`.
6. **Picture and sound.** The readout should show real size, fps and bitrate. "Hardware decode" appears when Chromium
   reports a power-efficient decoder.
7. **Controller.** Press a button on a pad first (browsers hide a pad until it is touched). Try the keyboard
   too: if the keyboard works and the pad does not, look at the standard-mapping check, not the protocol.
   If neither works, check the input packet constants.
8. **Hold a session for 10 minutes** to see whether the missing video-frame acks matter.
9. **Pull the network cable for ~10 s.** XboxLink should show "Reconnecting" and return on its own.

If something fails, copy the diagnostics from the error screen. The trace lists channel and handshake events with
timestamps, and the app log lists every REST call with its status (bodies and tokens are never logged).

## What was actually tested in the build sandbox

- 59 Node tests: the full sign-in chain against a fake Microsoft/Xbox sign-in (including XSTS error codes, token
  rotation, cancel, expired codes), the REST client against a local fake of the streaming service (204 polling,
  provisioning states, keepalive rejection), packet layout byte by byte, SDP/ICE helpers, stats maths, the input mapper
  and settings/secret storage. The real `main.js` is also driven through a fake Electron (window hardening, IPC
  validation, untrusted senders, session lifecycle, shell-link allow-list, quit-while-streaming).
- 11 loopback checks in real Chromium (version 159) against a fake console in the same page: channel labels and order,
  handshake order, packet sizes, H.264-only offer with a bitrate hint, wire-format candidates, a frozen picture
  detected while the peer still says "connected", failure and cleanup paths.
- 19 UI flow checks in the same Chromium: sign-in and cancel, console selection, settings applied to the next connection
  (a 20 Mbps hint and a 1080p request really reach the fake console), keyboard → controller packets, hide controls,
  idle fade, fullscreen toggle, automatic reconnect, Stop during reconnect, error screens, no page errors.

**First real run (2026-12-21, version 0.1.0, supplied as a diagnostics log):** Electron launched, sign-in completed,
the token chain succeeded, the console list loaded and `play` was accepted (HTTP 202). The next request then failed
because of the session-path bug above (fixed in 0.1.1, with regression tests that fail on the old code).

**Second real run (2026-12-26, version 0.1.1):** sign-in, console list, `play` (202 with a session id and path),
provisioning, configuration, the SDP offer and answer, and session deletion all worked. The ICE poll then answered
200 every 0.5 s for 25 s with content XboxLink did not recognise, and the connection was abandoned. Version 0.1.2
sends `messageType` on ICE messages, accepts any reply shape, and no longer treats an empty list as fatal.

**Third real run (2026-12-26, version 0.1.2):** the same steps worked up to the ICE exchange. The console then replied
`AgentCommandError ... Network::PerformIceExchangeV1Command failed ... State ServerIceExchangeCommandSent` 130 ms after
our candidates arrived (HRESULT -2147024322, which reads as an unhandled exception inside the console's agent). The
most likely reason is that every candidate was sent as an object, where the documented form is a JSON text. 0.1.3
sends the documented form. The `messageType` field added in 0.1.2 was a guess from memory and is switched off.

**Fourth real run (2026-12-27, version 0.1.3):** this got much further. Candidates in the documented form were
accepted: the console returned 5 candidates, ICE connected, all four data channels opened, `HandshakeAck` arrived, the
handshake completed and the console sent `titleinfo`. Then no picture appeared for 20 s and the attempt ended with
`NO_VIDEO`. 0.1.3 judged "a frame arrived" by asking the `<video>` element, which sits hidden behind the connecting
page and may never report frames, so a stream could have been flowing unnoticed. 0.1.4 counts decoded frames from
WebRTC's own statistics instead, asks for keyframes every second until the picture starts (as another working client
does), logs everything the console says, and writes a stats line (packets, frames decoded, decoder, codec) to the
trace. The next log will show whether packets arrive and whether they decode.

**Still not tested:** a picture on screen, the handshake on the data channels, audio, GPU decoding, a
physical controller, `safeStorage` behaviour, and the title-bar overlay on Windows 10 and 11.
The fake console only speaks the protocol as I understand it, so it cannot show that a real Xbox agrees.
