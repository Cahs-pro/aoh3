# Phase status

| # | Phase | Status | How it was verified |
|---|---|---|---|
| 1 | Website interface | Done | Headless Chromium against the real backend: desktop/mobile layout, honest "no emulator" state, file checks, settings, fullscreen, reload reconnect, no CSP violations |
| 2 | Node.js server | Done | Automated tests (tokens, sessions, rate limits, config, manager, routes, real WebSocket server); real `server.js` run |
| 3 | APK upload & validation | Done | Tests: ZIP central-directory reader, aapt2 badging parser, hostile package/activity names, size cap, replace/cleanup, 0600 files; e2e upload in browser |
| 4 | Android Emulator + ADB | Written, **not run on real Android** | Tests drive `AdbEmulatorProvider` against scripted fake `adb`/`emulator`/`avdmanager`: exact command lines, state sequence, install-error mapping, early-exit and abort handling, process cleanup |
| 5 | Screen streaming | Written, **not run on real Android** | Binary PNG frames over WebSocket verified server-side (tests) and drawn on the canvas in Chromium (fake frames). Uses WebSocket, not WebRTC |
| 6 | Mouse / touch / keyboard | Written, **not run on real Android** | Mapper unit-tested; browser click, drag and Back verified to produce the expected `adb shell input` lines against the fake `adb` |
| 7 | Test the real AoH3 APK | **Not done** | Needs a machine with the Android SDK and KVM. See `yapilacaklar.md` |
| 8 | GitHub & deployment | Docs written, unexecuted | `docs/DEPLOYMENT.md`, `yapilacaklar.md` |

Caveats: the authoring sandbox could not install npm packages, so real Express never ran (a minimal stand-in was used for the HTTP layer). It also had no KVM or Android SDK, so no real emulator ever ran. **Nothing in this repository has run Android or Age of History 3.**
