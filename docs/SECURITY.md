# Security model

| Requirement | Status in this build |
|---|---|
| Never execute uploaded APKs on the host | The backend has no code path that runs an APK. It is parsed (ZIP directory + `aapt2 dump badging`) and only ever passed to `adb install` for the emulator. |
| Validate uploaded files | Client: extension, size, ZIP magic. Server: hard byte cap while streaming, ZIP directory checks, manifest/dex presence, `aapt2`, strict package/activity name patterns (they reach `adb shell`), 0600 files in a per-session folder. |
| Authentication & session authorization | Signed bearer token **and** a live server-side session are both required; logout/expiry revokes instantly. Optional `ACCESS_CODE` gate (timing-safe compare). |
| Session timeouts | Idle (default 20 min) and absolute (default 120 min); sweeper + lazy expiry; ending a session stops its emulator. |
| Rate limiting | Per-IP: global API, session creation, emulator start, upload; WebSocket per-connection message cap. |
| Resource limits | Max sessions, per-IP sessions, concurrent emulators, WS connections (global/IP/session). RAM/cores/disk per emulator from `config/emulator.json`; add container/VM limits too. |
| Do not expose ADB | Backend never proxies ADB. It starts a private ADB server on `ADB_SERVER_PORT`; block 5037/5038/5554+ in your firewall. `docker-compose.yml` publishes only the web port, on `127.0.0.1`. |
| Temporary files | Per-session upload dir, removed on session end and wiped at startup. Compose mounts `/tmp` as tmpfs. |

Other measures: strict CSP (no inline script/style), `nosniff`, `no-referrer`, frame denial, `Permissions-Policy`; CORS allow-list and WebSocket `Origin` check; no cookies, so no CSRF surface; JSON body limit 10 KB; errors never leak stack traces; the public `/api/health` omits filesystem paths; default bind is `127.0.0.1`; production refuses to boot without a strong `SESSION_SECRET`.

## Known limits (be aware)

- Rate limiting and sessions are in-memory: single-process only, reset on restart. Use Redis/DB if you scale out.
- `ACCESS_CODE` is a shared secret, not per-user accounts. Add real accounts before opening this to the public.
- Running third-party APKs is inherently risky. Even inside an emulator, use a dedicated, disposable host/VM, no secrets on it, and no outbound access to your private network.
- Tokens live in `sessionStorage` in the browser (cleared when the tab closes).
- Legal: the project distributes no game files. Users must supply an APK they are entitled to use.
