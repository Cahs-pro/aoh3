# /emulator

The Android runtime is driven by `backend/src/emulator/adbProvider.js` (Android Emulator + ADB). This folder is reserved for emulator-side assets (for example a KVM-enabled emulator Dockerfile) if you later move the emulator off the API host.

Rules the implementation follows (and `EmulatorManager` enforces):

1. One emulator per session; ownership checked on every call.
2. Uploaded APKs are only handed to `adb install` inside the emulator. They are never executed on the host.
3. A private ADB server is started on `ADB_SERVER_PORT` (default 5038). The project never publishes ADB or emulator console ports; keep them blocked in your firewall.
4. RAM/CPU/disk/screen come from `config/emulator.json`.
5. `stop()` is idempotent and always kills the emulator process and removes temporary files.

Status: written and tested against scripted fake tools only. Verify on real hardware with `yapilacaklar.md`.
