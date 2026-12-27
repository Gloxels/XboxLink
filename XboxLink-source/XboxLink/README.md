# XboxLink

An unofficial Windows app that streams your own Xbox console to your PC ("Remote Play"), with a dark, glassy interface.
It talks to the same cloud-brokered streaming service as the Xbox app, following the approach of open-source clients
(Greenlight, Kite and others). Video and audio are plain WebRTC (H.264 video), decoded by Chromium, with hardware
acceleration when your GPU allows it.

> **Read this first: nothing here has touched a real Xbox yet.**
> It was written in a sandbox with no Windows, no Xbox and no internet for build tools. Every part that does not need
> those was tested (see [Status](#status)). The first real connection is the test that matters, and
> [VERIFY.md](VERIFY.md) walks through it step by step.

## Get the .exe

You need to build it once, because the sandbox it was written in could not produce a Windows executable.

**A. GitHub builds it for you (no tools to install)**
1. Create a private GitHub repository and upload this folder.
2. Open **Actions → Build Windows EXE → Run workflow**.
3. When it finishes, download the **XboxLink-portable** artifact. Unzip it and double-click `XboxLink-portable.exe`.

**B. Build on your PC**
1. Install the LTS version of [Node.js](https://nodejs.org).
2. Double-click `build-windows.bat`. It installs the build tools, runs the self-tests and packages
   `release\XboxLink-portable.exe`.

**C. Run from source while developing:** `npm install`, then `npm start`.

The EXE is unsigned, so Windows SmartScreen will say "unknown publisher": choose *More info → Run anyway*.
Nothing needs to be installed to run the portable file. The self-tests run before packaging; if one fails you get a
warning, but the build still finishes so you are never blocked from trying the app.

## Screens

Rendered by the real interface against a **fake console** (the video is a synthetic test picture, not an Xbox).

| | |
|---|---|
| ![Dashboard](docs/preview/dashboard.png) | ![Streaming](docs/preview/streaming.png) |
| ![Connecting](docs/preview/connecting.png) | ![Settings](docs/preview/settings.png) |

## Set up your Xbox (once)

- **Settings → Devices & connections → Remote features →** turn on remote features.
- Set the **power mode to Sleep** so the console can wake up for you. A console that is fully off cannot be woken remotely.
- Sign in on the console with the same Microsoft account you use in XboxLink.
- If you filter DNS, allow `wns.windows.com` (the console uses it to register with the streaming service).

## Using it

1. **Sign in with Microsoft.** XboxLink shows a short code; you enter it at microsoft.com/link. Your password never goes
   through the app. The refresh token is stored encrypted with Windows (DPAPI).
2. Pick your console and press **Connect to Xbox**.
3. Play. `F11` toggles fullscreen, `H` hides every control, `` ` `` toggles the connection readout, `Esc` leaves fullscreen.
   The on-screen Xbox button opens the guide (a physical controller cannot send it through Windows).

Controller: any Xbox-layout pad the browser reports as "standard" is used automatically. The keyboard can act as a
controller too (list in Settings): WASD / IJKL sticks, arrow-key D-pad, Enter or Space = A, Backspace = B.

## Status

| Area | State |
|---|---|
| Microsoft sign-in, token chain, console list, session start | **Confirmed on a real run** (version 0.1.0 log): all succeeded against the real services. That run found a session-address bug, fixed in 0.1.1. |
| Wake-up, SDP offer and answer, ending a session | **Confirmed on a real run** (0.1.1 log). |
| ICE exchange, data channels, handshake | **Confirmed on a real run** (0.1.3 log): candidates accepted, ICE connected, channels open, handshake acknowledged. |
| Picture and sound | **Not yet confirmed.** 0.1.3 reported no video for 20 s; 0.1.4 measures it properly and logs what arrives. |
| Keepalive, the media link, data-channel handshake, controller input | Implemented. Tested against local fakes only. |
| WebRTC connection, 4 data channels, handshake, keyframe requests, controller packets | Implemented. Tested in real Chromium against a fake console, **not** a real Xbox. |
| Hardware video decode | Delegated to Chromium (D3D11). The readout shows whether the decoder reports itself as power-efficient. Not tested on a Windows GPU. |
| Audio | The console's audio track plays through the video element. Not tested with a real console. |
| Reconnect after a drop | Implemented (ICE loss, or frames stop for 10 s). Up to 3 attempts. Tested against the fake console. |
| Interface (dashboard, connecting, streaming, errors, settings) | Done. Screens were rendered and exercised in Chromium; the Electron window itself was never launched. |
| Windows packaging | Configured (electron-builder, portable). **Not built** here. |

### Things that work differently from what you might expect

- **Resolution and bitrate are requests.** The console decides what it sends. The live readout shows the real size,
  frame rate and bitrate. There is no documented client-side frame-rate switch, so there is no 30/60 fps toggle; 60 fps
  appears when the console, game and network allow it.
- **No manual IP entry or LAN discovery.** The streaming service finds your console through your Microsoft account;
  the media should then flow directly over your LAN when both are on the same network (the readout says "Local network").
  There is no public local API to connect by IP.
- **Controller vibration is not implemented.** I could not find the rumble report format in any source I could read.
- **Mouse pass-through and multiple controllers are not implemented.** The keyboard works as a gamepad.
- **Remote (away from home) play** is up to the Xbox service and your router; XboxLink does not add anything for it.

## Account and service notes

- This uses an **undocumented Microsoft service** reached the way other open-source clients reach it. It can change or
  stop working at any time, and its terms are Microsoft's, not this project's. Use your own console and account.
- Sign-in uses a **community-shared public Azure client ID** (it is not registered to XboxLink). You can use your own
  app registration (public client, personal accounts, "Allow public client flows" on) under Settings → Advanced. I did
  not verify that a self-registered ID is accepted by the streaming service.
- If a step stops working after a service change, edit `protocol.json` values without rebuilding: put a partial JSON in
  `%APPDATA%\XboxLink\protocol-override.json` (same keys as `src/shared/protocol.json`).

## Troubleshooting

Press **Technical details → Copy diagnostics** on the error screen, or Settings → Support. The log is redacted (tokens
and the last part of IP addresses are removed). The error tells you which step failed:

| Message | Meaning |
|---|---|
| "No Xbox found" | Remote features are off, or the console is signed in to another account. |
| "The console has not registered with the streaming service" | Console asleep with no network, DNS blocking `wns.windows.com`, or power mode is not Sleep. |
| "The console did not connect in time" | Offer/answer worked but UDP media cannot flow: firewall, VPN, guest Wi-Fi or client isolation. |
| "Connected, but no video arrived" | Usually the GPU driver cannot decode H.264. Update it. |
| Sign-in loops back to the start | The streaming service rejected the token chain. See VERIFY.md, step 1. |

## Checking your build

```
npm test               59 Node tests: auth chain, REST client vs a fake service, packets, input, store,
                       and the real main.js driven through a fake Electron
npm run check:browser  needs: npm i --no-save playwright && npx playwright install chromium
                       11 WebRTC loopback checks + 19 UI flow checks in real Chromium
npm run preview        serves the interface with a fake console so you can look at every screen in any browser
                       (add  -- --shots  to write screenshots; needs Playwright)
```

## Layout

```
src/main/        Electron main process: sign-in (auth.js), Xbox REST client (xhome.js), IPC, window hardening
src/preload/     The only bridge to the page (fixed list of calls, no tokens)
src/renderer/    The interface, plus stream/: peer connection, data channels, input, packets, stats
src/shared/      protocol.json: every protocol constant in one editable file
test/ testlib/   Node tests and the fake streaming service
tools/           Loopback + UI checks in Chromium, the preview server and its fake bridge
```

The code has no runtime dependencies. Electron and electron-builder are build-time tools only.

## Not affiliated

XboxLink is not made, endorsed or supported by Microsoft or Xbox. "Xbox" is a trademark of Microsoft.
MIT licensed (see LICENSE).
