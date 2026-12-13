# AoH3 CLOUD EMULATOR

Play **your own, legally obtained** Age of History 3 Android APK in a web browser. The APK is installed into a **real Android emulator** and its screen is streamed to the page. This is not an HTML recreation of the game, and the page never shows a fake screen.

## Honest status

All six build phases are **written**: web UI, API/auth/limits, APK upload with real validation, Android Emulator + ADB control, screen streaming, mouse/touch/keyboard input. 55 automated tests pass, and the full pipeline was exercised end to end in a real browser against **scripted fake** `adb`/`emulator`/`aapt2` tools.

**Never verified on real Android.** The build sandbox had no KVM, no Android SDK and no network, so no real emulator and no real Age of History 3 APK has ever run through this code. Phase 7 (testing the real game) is yours: follow **[yapilacaklar.md](yapilacaklar.md)** (Turkish, step by step). Streaming is PNG frames over WebSocket, not WebRTC; see the limitations there. Details in [docs/PHASES.md](docs/PHASES.md).

If the host has no Android SDK/KVM, the server still runs, the UI says exactly what is missing, and *Start Game* answers `503`. Nothing is ever faked in the game view.

## Why not just host it for free?

Vercel and GitHub Pages cannot run an Android emulator, and (as far as I know) free hosting tiers don't offer hardware virtualization. The free path is **local mode**: backend + emulator on your own computer, browser anywhere on your network. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Quick start

Requires Node.js ≥ 20.12.

```bash
npm run install:all          # installs express + ws in backend/
npm test                     # 55 tests, should all pass
cp .env.example .env         # optional locally; required (SESSION_SECRET) in production
npm start                    # http://127.0.0.1:3000
npm run check-env            # what is missing for the Android part
```

Open <http://127.0.0.1:3000>. Without the Android SDK you will see *Emulator: Unavailable* with the reasons listed, which is the truthful result. With the SDK and KVM set up ([docs/ANDROID_SDK_SETUP.md](docs/ANDROID_SDK_SETUP.md)) it becomes *Ready*; then upload your APK and press Start Game.

> The build sandbox could not install npm packages, so real Express was never executed (a minimal stand-in ran the HTTP layer). If `npm start` misbehaves on your machine, look there first.

## Layout

```
frontend/   index.html style.css app.js config.js favicon.svg   static site (no build step)
backend/    server.js  src/{config,errors,logger,app}.js
            src/security/ sessions/ emulator/ realtime/ routes/   test/
emulator/   notes/assets for the Android runtime (the driver is backend/src/emulator/adbProvider.js)
scripts/    check-environment.js
config/     emulator.json   AVD defaults
docs/       ARCHITECTURE SECURITY ANDROID_SDK_SETUP DEPLOYMENT PHASES
yapilacaklar.md   step-by-step to-do list (Turkish)
Dockerfile  → backend/Dockerfile      docker-compose.yml   .env.example
```

## API (summary)

`GET /api/health` · `POST|GET|DELETE /api/session` · `GET /api/emulator/status` · `POST /api/emulator/start` · `POST /api/emulator/stop` · `POST /api/upload?name=` (raw APK body) · WebSocket `/ws`. Full contract in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Configuration

All settings are environment variables; see `.env.example`. Important: `SESSION_SECRET` (required in production), `ACCESS_CODE` (set it on anything reachable by others), `ALLOWED_ORIGINS` (when the frontend is hosted elsewhere), `ANDROID_SDK_ROOT`.

## Security

Default bind is loopback; bearer tokens + server-side sessions; idle/absolute timeouts; rate limits; strict CSP; Origin checks; ADB is never exposed. APKs are never executed on the host. Read [docs/SECURITY.md](docs/SECURITY.md) for guarantees and limits.

## Legal

No game files are included or distributed. Upload only an APK you are entitled to use. Age of History 3 belongs to its respective owners; this project is unaffiliated.
