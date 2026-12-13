'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const IS_WIN = process.platform === 'win32';
const EXTS = IS_WIN ? ['.exe', '.bat', '.cmd', ''] : [''];

function isExecutable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findIn(name, dirs) {
  for (const dir of dirs) {
    for (const ext of EXTS) {
      const candidate = path.join(dir, name + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}

function pathDirs() {
  return (process.env.PATH || '').split(path.delimiter).filter(Boolean);
}

function versionDesc(a, b) {
  const pa = a.split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = b.split(/[^0-9]+/).filter(Boolean).map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function subdirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort(versionDesc);
  } catch {
    return [];
  }
}

function run(file, args, timeout = 5000) {
  return new Promise((resolve) => {
    // execFile never goes through a shell, so no argument can be interpreted as shell syntax.
    execFile(file, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Locate the Android tooling this project needs.
 * Every check has:
 *   hint   - safe to show to any client (no filesystem paths)
 *   detail - local diagnostics only (CLI script / server log), never sent over the API
 */
async function detectEnvironment(config) {
  const sdk = config.emulator.sdkRoot;
  const sdkOk = Boolean(sdk) && fs.existsSync(sdk) && fs.statSync(sdk).isDirectory();
  const checks = [];

  checks.push({
    id: 'sdk',
    label: 'Android SDK',
    required: true,
    ok: sdkOk,
    path: sdkOk ? sdk : null,
    hint: sdkOk ? 'Found.' : 'Set ANDROID_SDK_ROOT to your Android SDK folder.',
    detail: sdkOk ? sdk : sdk ? `Directory does not exist: ${sdk}` : 'ANDROID_SDK_ROOT / ANDROID_HOME is not set.'
  });

  const dirs = (...parts) => (sdkOk ? [path.join(sdk, ...parts)] : []);

  const adb = findIn('adb', [...dirs('platform-tools'), ...pathDirs()]);
  let adbVersion = null;
  if (adb) {
    const out = await run(adb, ['version']);
    const m = /Android Debug Bridge version ([\d.]+)/.exec(out.stdout);
    adbVersion = m ? m[1] : null;
  }
  checks.push({
    id: 'adb',
    label: 'ADB',
    required: true,
    ok: Boolean(adb && adbVersion),
    path: adb,
    hint: adb && adbVersion ? 'Found.' : 'Install the Android "platform-tools" package.',
    detail: adb ? `${adb}${adbVersion ? ` (version ${adbVersion})` : ' (did not respond to "adb version")'}` : 'adb not found in the SDK or PATH.'
  });

  const emulator = findIn('emulator', [...dirs('emulator'), ...pathDirs()]);
  checks.push({
    id: 'emulator',
    label: 'Android Emulator',
    required: true,
    ok: Boolean(emulator),
    path: emulator,
    hint: emulator ? 'Found.' : 'Install the Android "emulator" package.',
    detail: emulator || 'emulator binary not found in <sdk>/emulator or PATH.'
  });

  const cmdlineDirs = sdkOk
    ? [
        path.join(sdk, 'cmdline-tools', 'latest', 'bin'),
        ...subdirs(path.join(sdk, 'cmdline-tools')).map((v) => path.join(sdk, 'cmdline-tools', v, 'bin')),
        path.join(sdk, 'tools', 'bin')
      ]
    : [];
  const avdmanager = findIn('avdmanager', [...cmdlineDirs, ...pathDirs()]);
  checks.push({
    id: 'avdmanager',
    label: 'AVD Manager',
    required: true,
    ok: Boolean(avdmanager),
    path: avdmanager,
    hint: avdmanager ? 'Found.' : 'Install the Android "cmdline-tools" package.',
    detail: avdmanager || 'avdmanager not found in <sdk>/cmdline-tools/*/bin or PATH.'
  });

  const buildToolDirs = sdkOk ? subdirs(path.join(sdk, 'build-tools')).map((v) => path.join(sdk, 'build-tools', v)) : [];
  const aapt2 = findIn('aapt2', [...buildToolDirs, ...pathDirs()]);
  checks.push({
    id: 'aapt2',
    label: 'APK analysis (aapt2)',
    required: true,
    ok: Boolean(aapt2),
    path: aapt2,
    hint: aapt2 ? 'Found.' : 'Install an Android "build-tools" package.',
    detail: aapt2 || 'aapt2 not found in <sdk>/build-tools/* or PATH.'
  });

  checks.push(checkAcceleration());

  return {
    checkedAt: Date.now(),
    platform: process.platform,
    arch: process.arch,
    ok: checks.every((c) => !c.required || c.ok),
    checks
  };
}

function checkAcceleration() {
  const base = { id: 'accel', label: 'Hardware virtualization', required: true };
  if (process.platform !== 'linux') {
    return {
      ...base,
      ok: true,
      skipped: true,
      hint: 'Not checked on this OS (the emulator uses HVF/WHPX). Verify with "emulator -accel-check".',
      detail: `No automatic check on ${process.platform}.`
    };
  }
  try {
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return { ...base, ok: true, hint: 'KVM is available.', detail: '/dev/kvm is readable and writable.' };
  } catch (err) {
    const missing = err.code === 'ENOENT';
    return {
      ...base,
      ok: false,
      hint: missing
        ? 'KVM is not available on this host (no /dev/kvm). Enable CPU virtualization or use a host that exposes it.'
        : 'KVM exists but this user cannot access it. Add the user to the "kvm" group.',
      detail: missing ? '/dev/kvm does not exist.' : `/dev/kvm: ${err.code}`
    };
  }
}

/** Cached, de-duplicated environment probe (the checks spawn processes, so they must not run per request). */
function createEnvironmentProbe({ config, ttlMs = 30000, detect = detectEnvironment, now = Date.now }) {
  let cached = null;
  let inflight = null;

  return {
    async get({ force = false } = {}) {
      if (!force && cached && now() - cached.checkedAt < ttlMs) return cached;
      if (!inflight) {
        inflight = detect(config)
          .then((result) => {
            cached = result;
            return result;
          })
          .finally(() => {
            inflight = null;
          });
      }
      return inflight;
    }
  };
}

/** Strip local paths: the public view of a check. */
function publicCheck(check) {
  return { id: check.id, label: check.label, ok: check.ok, required: check.required, hint: check.hint };
}

function reasonsFromChecks(checks) {
  return checks
    .filter((c) => c.required && !c.ok)
    .map((c) => ({ code: `ENV_${c.id.toUpperCase()}`, message: `${c.label}: ${c.hint}` }));
}

module.exports = { detectEnvironment, createEnvironmentProbe, publicCheck, reasonsFromChecks };
