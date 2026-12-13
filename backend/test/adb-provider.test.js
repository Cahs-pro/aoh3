'use strict';

/*
 * Exercises AdbEmulatorProvider's orchestration against scripted FAKE adb / emulator / avdmanager.
 * This proves the command sequence, state reporting, error mapping and cleanup. It does NOT prove
 * that a real Android emulator behaves this way: that must be checked on a real machine.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { AdbEmulatorProvider } = require('../src/emulator/adbProvider');
const { createEnvironmentProbe } = require('../src/emulator/environment');
const { UploadStore } = require('../src/uploads/uploadStore');
const { silentLogger } = require('../src/logger');
const { testConfig, makePng, tmpDir } = require('./helpers');

const posix = process.platform !== 'win32';
const sh = (file, body) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

function world() {
  const root = tmpDir('fakesdk-');
  const state = path.join(root, 'state');
  fs.mkdirSync(state);
  const sdk = path.join(root, 'sdk');
  const log = path.join(state, 'log.txt');
  const shellLog = path.join(state, 'shell.txt');
  const pngFile = path.join(state, 'frame.png');
  fs.writeFileSync(pngFile, makePng(4, 2));
  fs.writeFileSync(log, '');
  fs.writeFileSync(shellLog, '');

  sh(path.join(sdk, 'platform-tools/adb'), `
echo "adb $*" >> "$FAKE_LOG"
while [ "$1" = "-P" ] || [ "$1" = "-s" ]; do shift 2; done
case "$1" in
  version) echo "Android Debug Bridge version 1.0.41";;
  install)
    echo "Performing Streamed Install"
    if [ -n "$FAKE_INSTALL_FAIL" ]; then echo "adb: failed to install: Failure [$FAKE_INSTALL_FAIL: nope]"; exit 1; fi
    echo "Success";;
  exec-out) cat "$FAKE_PNG";;
  shell)
    shift
    case "$1" in
      getprop) if [ -n "$FAKE_EMU_EXIT" ]; then exit 1; fi; if [ -n "$FAKE_NOT_BOOTED" ]; then echo 0; else echo 1; fi;;
      am) echo "Starting: Intent { cmp=$4 }";;
      pidof) echo 4242;;
      "") cat >> "$FAKE_SHELL";;
    esac;;
esac
exit 0`);
  sh(path.join(sdk, 'emulator/emulator'), `
echo "emulator $*" >> "$FAKE_LOG"
echo $$ > "$FAKE_STATE/emulator.pid"
if [ -n "$FAKE_EMU_EXIT" ]; then echo "KVM missing" >&2; exit 3; fi
trap 'exit 0' TERM
while true; do sleep 1; done`);
  sh(path.join(sdk, 'cmdline-tools/latest/bin/avdmanager'), `
echo "avdmanager $*" >> "$FAKE_LOG"
case "$1" in
  list) ;;
  create) cat > /dev/null; mkdir -p "$ANDROID_AVD_HOME/aoh3_avd.avd"; echo "hw.ramSize=1024" > "$ANDROID_AVD_HOME/aoh3_avd.avd/config.ini";;
esac
exit 0`);
  sh(path.join(sdk, 'build-tools/34.0.0/aapt2'), 'exit 0');

  Object.assign(process.env, {
    FAKE_LOG: log, FAKE_SHELL: shellLog, FAKE_PNG: pngFile, FAKE_STATE: state, ANDROID_AVD_HOME: path.join(root, 'avd')
  });
  for (const k of ['FAKE_INSTALL_FAIL', 'FAKE_NOT_BOOTED', 'FAKE_EMU_EXIT']) delete process.env[k];

  const config = testConfig({ ANDROID_SDK_ROOT: sdk });
  const uploads = new UploadStore({ dir: path.join(root, 'up'), maxBytes: 1e6, logger: silentLogger, inspector: async () => ({ packageName: 'com.example.aoh3', launchActivity: 'com.example.aoh3.AndroidLauncher', abis: [], warnings: [] }) });
  const provider = new AdbEmulatorProvider({ config, probe: createEnvironmentProbe({ config }), uploads, logger: silentLogger });
  provider._pollMs = 20;
  const read = (f) => fs.readFileSync(f, 'utf8');
  return { root, state, log, shellLog, config, uploads, provider, read, logText: () => read(log) };
}

async function withApk(w, sessionId = 's1') {
  await w.uploads.save(sessionId, Readable.from([Buffer.from('apk')]), { name: 'game.apk' });
  const rec = w.uploads.get(sessionId);
  return { ...rec };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('provider: boots, installs, launches, streams frames, forwards taps, and shuts down cleanly', { skip: !posix }, async (tc) => {
  const w = world();
  const apk = await withApk(w);
  const states = [];
  const ctrl = new AbortController();
  tc.after(() => w.provider.stop('s1'));
  await w.provider.start({ sessionId: 's1', apk, signal: ctrl.signal, onState: (s) => states.push(s) });
  assert.deepEqual(states, ['booting', 'installing', 'launching']);

  const log = w.logText();
  assert.match(log, /avdmanager list avd -c/);
  assert.match(log, /avdmanager create avd -n aoh3_avd -k system-images;android-30;google_apis;x86_64 -d pixel_5 --force/);
  assert.match(log, /emulator -avd aoh3_avd -port 5554 -read-only -no-snapshot -no-boot-anim -gpu swiftshader_indirect -memory 2048 -cores 2 -no-window -no-audio/);
  assert.match(log, /adb -P 5038 -s emulator-5554 install -r -t .*\.apk/);
  assert.match(log, /shell am start -n com\.example\.aoh3\/com\.example\.aoh3\.AndroidLauncher/);
  assert.ok(!/adb (?!-P 5038|version)/.test(log), 'every adb call uses the private server port');
  assert.match(fs.readFileSync(path.join(w.root, 'avd/aoh3_avd.avd/config.ini'), 'utf8'), /hw\.ramSize=2048[\s\S]*hw\.lcd\.width=1280/);

  const frame = await w.provider.captureFrame('s1');
  assert.deepEqual([frame.width, frame.height], [4, 2]);
  assert.equal(frame.png.subarray(1, 4).toString(), 'PNG');

  let t = 0;
  w.provider.runs.get('s1').mapper.now = () => t;
  await w.provider.sendInput('s1', { kind: 'pointer', action: 'down', id: 1, x: 0.5, y: 0.5 });
  t = 50;
  await w.provider.sendInput('s1', { kind: 'pointer', action: 'up', id: 1, x: 0.5, y: 0.5 });
  await wait(150);
  assert.equal(w.read(w.shellLog).trim(), 'input tap 2 1');

  const pid = Number(w.read(path.join(w.state, 'emulator.pid')));
  assert.ok(alive(pid));
  await w.provider.stop('s1');
  await w.provider.stop('s1'); // idempotent
  await wait(50);
  assert.equal(alive(pid), false, 'emulator process is gone');
  assert.match(w.logText(), /emu kill/);
  assert.match(w.logText(), /kill-server/);
  assert.equal(w.provider.runs.size, 0);
  await assert.rejects(w.provider.captureFrame('s1'), (e) => e.code === 'NOT_RUNNING');
});

test('provider: install failures are mapped to a clear message', { skip: !posix }, async () => {
  const w = world();
  const apk = await withApk(w);
  process.env.FAKE_INSTALL_FAIL = 'INSTALL_FAILED_NO_MATCHING_ABIS';
  await assert.rejects(
    w.provider.start({ sessionId: 's1', apk, signal: new AbortController().signal, onState() {} }),
    (e) => e.code === 'INSTALL_FAILED_NO_MATCHING_ABIS' && /ARM/.test(e.publicMessage)
  );
  await w.provider.stop('s1');
  assert.equal(w.provider.runs.size, 0);
});

test('provider: an emulator that dies during boot is reported (KVM hint) and cleaned up', { skip: !posix }, async () => {
  const w = world();
  const apk = await withApk(w);
  process.env.FAKE_EMU_EXIT = '1';
  await assert.rejects(
    w.provider.start({ sessionId: 's1', apk, signal: new AbortController().signal, onState() {} }),
    (e) => e.code === 'EMULATOR_EXITED' && /KVM/.test(e.publicMessage)
  );
  await w.provider.stop('s1');
  assert.equal(w.provider.runs.size, 0);
});

test('provider: aborting while the emulator is still booting stops it', { skip: !posix }, async () => {
  const w = world();
  const apk = await withApk(w);
  process.env.FAKE_NOT_BOOTED = '1';
  const ctrl = new AbortController();
  const starting = w.provider.start({ sessionId: 's1', apk, signal: ctrl.signal, onState() {} });
  await wait(300);
  const pid = Number(w.read(path.join(w.state, 'emulator.pid')));
  assert.ok(alive(pid));
  ctrl.abort();
  await assert.rejects(starting, (e) => e.code === 'ABORTED');
  await w.provider.stop('s1');
  await wait(50);
  assert.equal(alive(pid), false);
});

test('provider: refuses APK metadata that could reach the device shell', { skip: !posix }, async () => {
  const w = world();
  const apk = await withApk(w);
  for (const bad of [{ packageName: 'com.x; reboot' }, { launchActivity: 'A$(reboot)' }, null]) {
    await assert.rejects(
      w.provider.start({ sessionId: 's1', apk: bad === null ? null : { ...apk, ...bad }, signal: new AbortController().signal, onState() {} }),
      (e) => e.code === 'APK_INVALID'
    );
  }
  assert.equal(w.provider.runs.size, 0);
  assert.ok(!/emulator -avd/.test(w.logText()), 'no emulator was spawned');
});

test('provider.describe reflects the environment (fake SDK passes everything except KVM-less hosts)', { skip: !posix }, async () => {
  const w = world();
  const d = await w.provider.describe();
  const missing = d.reasons.map((r) => r.code);
  if (fs.existsSync('/dev/kvm')) assert.equal(d.canStart, true);
  else {
    assert.equal(d.canStart, false);
    assert.deepEqual(missing, ['ENV_ACCEL']);
  }
  assert.ok(d.checks.every((c) => !('path' in c)), 'public checks never carry paths');
});
