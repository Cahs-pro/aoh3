# Architecture

## The constraint that shapes everything

An Android emulator needs a real machine: a Linux (or macOS/Windows) host with the Android SDK and, for acceptable speed, hardware virtualization (KVM on Linux). **Static hosts such as Vercel and GitHub Pages cannot run it.** So the project is split in three:

```
 Browser (any device)            Control plane (Node.js)               Android runtime (Phase 4)
┌────────────────────┐  HTTPS   ┌──────────────────────────┐  ADB     ┌──────────────────────────┐
│ frontend/          │ ───────► │ backend/                 │ ───────► │ Android Emulator (AVD)   │
│ index.html         │  REST    │  Express  /api/*         │ loopback │  runs the ORIGINAL APK   │
│ style.css, app.js  │          │  ws       /ws            │ / private│  needs KVM               │
│                    │ ◄─────── │  sessions, auth, limits  │ network  │                          │
│ <video> shows the  │  WSS     │  EmulatorManager         │ ◄─────── │ screen capture ─► encoder│
│ emulator screen    │          │  EmulatorProvider (iface)│  frames  │                          │
└────────────────────┘ ◄═══════ └──────────────────────────┘          └──────────────────────────┘
        WebRTC video (Phase 5) — direct or via the backend
```

- **frontend/** is static. It can be served by the backend (local mode) or hosted on GitHub Pages/Vercel with `frontend/config.js` pointing at a backend URL.
- **backend/** is the control plane: sessions, authentication, rate limits, upload handling, signalling. It never runs an APK.
- **The Android runtime** is the only component that executes game code, inside the emulator's virtual machine.

If no emulator is reachable, the whole stack still starts, the UI says so and lists what is missing, and `POST /api/emulator/start` answers `503 EMULATOR_UNAVAILABLE`. Nothing pretends to run.

## Backend modules

| Module | Responsibility |
|---|---|
| `src/config.js` | Env parsing and validation; refuses to start on bad values; `features` flags flipped per phase |
| `src/security/` | HMAC bearer tokens, per-IP rate limiter, CORS/Origin policy, CSP and security headers, auth middleware |
| `src/sessions/sessionStore.js` | Sessions with idle timeout and absolute lifetime; global and per-IP caps; emits `ended` |
| `src/emulator/environment.js` | Detects SDK, `adb`, `emulator`, `avdmanager`, `aapt2`, KVM (no shell, `execFile` only); cached |
| `src/emulator/provider.js` | `EmulatorProvider` contract; `PendingProvider` placeholder that can never start anything |
| `src/emulator/manager.js` | Per-session lifecycle, capacity, idempotent stop, cleanup on session end |
| `src/routes/*` | `/api/health`, `/api/session`, `/api/emulator/*`, `/api/upload` |
| `src/realtime/signaling.js` | `/ws`: auth handshake, status pushes, later WebRTC signalling and input |

### Emulator state machine

`idle → starting → booting → installing → launching → running → stopping → idle`, with `error` reachable from any start step (restartable). `stop` is allowed from any state and aborts an in-flight start.

## HTTP API

| Method & path | Auth | Phase | Notes |
|---|---|---|---|
| `GET /api/health` | none | 2 | Public: version, phase, feature flags, limits, emulator availability and *why not* (no paths) |
| `POST /api/session` | access code if `ACCESS_CODE` set | 2 | Returns `{ token, session }` |
| `GET /api/session` / `DELETE /api/session` | bearer | 2 | Validate / end (stops emulator, deletes files) |
| `GET /api/emulator/status` | bearer | 2 | State, availability, reasons, session expiry |
| `POST /api/emulator/start` | bearer | 4 | `202` with status; progress over WebSocket. `503` with reasons when unavailable, `400 NO_APK` before an upload |
| `POST /api/emulator/stop` | bearer | 2 | Idempotent |
| `POST /api/upload?name=` | bearer | 3 | Body is the raw APK (`application/vnd.android.package-archive`), streamed to disk with a byte cap. `201 {apk}` (package, version, ABIs, warnings), `422` invalid APK, `413` too large, `503` if the server has no Android tools |

Errors always look like `{ "error": { "code", "message", "details?" } }`.

## WebSocket protocol (`/ws`)

JSON text frames from the client, ≤ 64 KiB. First message must be `{type:"auth", token}` within 5 s (tokens are never put in the URL).

Client → server: `auth`, `ping`, `status`, `stream-start`, `stream-stop`, `input` (`kind: pointer | key | nav`).
Server → client: `hello`, `ready {sessionId,status}`, `status {status}` (pushed on every state change), `pong`, `frame-info {width,height}`, `session-ended {reason}`, `error {code,message}` and **binary frames**: byte 0 = `1` (PNG), bytes 1.. = the PNG screenshot. `webrtc-*` messages are reserved and answered with `NOT_IMPLEMENTED`.

Close codes: `4400` bad frame · `4401` unauthenticated · `4403` session ended · `4409` too many sockets for the session · `4429` message flood.

## Implemented design (phases 3–6)

**Upload (3).** Raw body streamed to `UPLOAD_DIR/<sessionId>/<id>.apk` (mode 0600) with a hard byte cap and SHA-256. The ZIP central directory is read directly (no extraction): manifest and dex must exist, entry count is capped. `aapt2 dump badging` supplies the **real** package name, launcher activity, SDK levels and ABIs. Package/activity names are re-validated against strict patterns because they later reach `adb shell`. A compatibility report lists warnings (ARM-only libraries on x86_64, minSdk above the image, Play services). Files are deleted when the session ends and wiped at boot.

**Emulator (4).** `AdbEmulatorProvider`: create the AVD from `config/emulator.json` (RAM, cores, 1280×720 landscape screen), start a private ADB server, spawn `emulator -avd … -port <slot> -read-only -no-snapshot -no-window`, wait for `sys.boot_completed`, `adb install -r -t`, `am start -n <pkg>/<activity>` (or `monkey` fallback), wait for the app process. Install errors are mapped to readable messages. `stop()` runs `emu kill`, SIGTERM, then SIGKILL after 8 s.

**Streaming (5).** One capture loop per watched session using `adb exec-out screencap -p`, paced by `STREAM_MAX_FPS`, unchanged frames skipped, slow viewers skipped. Chosen because it needs no native dependencies and works in every browser. WebRTC/H.264 (scrcpy-style) is the upgrade path for latency.

**Input (6).** The browser normalizes pointer/keyboard events to `[0,1]` coordinates against the visible canvas (letterbox-aware). The server maps them to device pixels and keeps one persistent `adb shell`; a tap, long press or swipe is emitted when the pointer is released. Only integers and `[A-Za-z0-9]` ever reach the shell.

**Still to do (7).** Run the real AoH3 APK on a KVM host and record findings (`yapilacaklar.md`).
