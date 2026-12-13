# Android SDK setup

> These steps use standard Android SDK tooling, but they have **not** been executed as part of this build (the authoring sandbox has no network, no KVM and no SDK). Treat them as a checklist and fix versions as needed. `npm run check-env` tells you what is still missing.

## 1. Hardware virtualization

**Linux (recommended):**
```bash
sudo apt install qemu-kvm cpu-checker
sudo adduser "$USER" kvm        # then log out and back in
kvm-ok                          # should say: KVM acceleration can be used
ls -l /dev/kvm                  # must exist and be accessible to your user
```
Inside a VM or cloud instance this needs *nested virtualization*, which many cheap/free hosts do not provide. If `/dev/kvm` does not exist, the emulator will be unusably slow or refuse to start.

**macOS / Windows:** the emulator uses Hypervisor.framework / WHPX (enable "Windows Hypervisor Platform"). Fine for local development.

## 2. Install the SDK command-line tools

Need Java 17+ (`java -version`).

```bash
export ANDROID_SDK_ROOT="$HOME/Android/Sdk"
mkdir -p "$ANDROID_SDK_ROOT/cmdline-tools"
# Download "Command line tools only" for your OS from https://developer.android.com/studio#command-line-tools-only
unzip commandlinetools-linux-*_latest.zip -d "$ANDROID_SDK_ROOT/cmdline-tools"
mv "$ANDROID_SDK_ROOT/cmdline-tools/cmdline-tools" "$ANDROID_SDK_ROOT/cmdline-tools/latest"

export PATH="$PATH:$ANDROID_SDK_ROOT/cmdline-tools/latest/bin:$ANDROID_SDK_ROOT/platform-tools:$ANDROID_SDK_ROOT/emulator"
yes | sdkmanager --licenses
```

## 3. Install packages

```bash
sdkmanager "platform-tools" "emulator" "build-tools;34.0.0" "platforms;android-30" \
           "system-images;android-30;google_apis;x86_64"
```

Matches `config/emulator.json`. If AoH3 needs ARM libraries, verify ARM translation works on the chosen image (Phase 7); otherwise try a newer API level or an `arm64-v8a` image on Apple Silicon.

## 4. Create and smoke-test an AVD manually

```bash
avdmanager create avd -n aoh3_avd -k "system-images;android-30;google_apis;x86_64" -d pixel_5
emulator -avd aoh3_avd -no-window -no-audio -gpu swiftshader_indirect -no-snapshot &
adb wait-for-device
adb shell getprop sys.boot_completed      # prints 1 when booted
adb install /path/to/your-legal-copy.apk
```

## 5. Point the project at it

```bash
cp .env.example .env     # set ANDROID_SDK_ROOT=$HOME/Android/Sdk
npm run check-env        # every line should read OK
```

When every check passes, the server can drive the emulator (`AdbEmulatorProvider`). That path has been tested only against scripted fake tools, so run the manual smoke test above (or `yapilacaklar.md`) before trusting it with a real game.
