# Changelog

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
