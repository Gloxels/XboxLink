# Changelog

## 0.1.2
- Second real-run finding: sign-in, session start, wake-up, the SDP answer and clean-up all worked, then the
  console's reply to the ICE poll was 200 every time but contained nothing XboxLink recognised, and the connection
  was abandoned after 25 s.
- ICE messages now carry `messageType: "iceCandidate"` (the SDP message already carried one); the console tells
  message kinds apart by that field, so without it our candidates were probably ignored. Unconfirmed until it runs.
- The console's candidate list is now understood in any wrapper (arrays, nested objects, JSON inside strings, bare
  lines), and an empty or odd list is no longer fatal: XboxLink carries on and lets the console connect to its
  candidates. The odd reply is logged once so its real shape can be seen.
- The stream trace now says how many candidates were in the answer, and which kinds XboxLink sent.

## 0.1.1
- Fixed: the session address returned by the service has no leading slash; XboxLink glued it onto the host name
  (`...xboxlive.comv5`), so every request after "start session" failed and was reported as a generic network error.
  Found from the first real-world log. Regression tests reproduce it and fail on 0.1.0.
- Failed attempts no longer leave sessions open on the service side: ending a session uses the corrected address too.
- Network errors now name the host that could not be reached.
- The log includes a short snippet of the service's reply for HTTP errors and for play / state / configuration.
- The log hides the Windows account name that appears in file paths.

## 0.1.0
- First version: Microsoft sign-in, console list, session, WebRTC connection, controller and keyboard input,
  glass interface, reconnect.
