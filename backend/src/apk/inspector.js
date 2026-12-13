'use strict';

const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { AppError } = require('../errors');

const MAX_ENTRIES = 50000;
const MAX_CENTRAL_DIR = 32 * 1024 * 1024;

// These values are later passed to `adb shell`, so they are validated strictly (shell-injection guard).
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;
const ACTIVITY_RE = /^[A-Za-z_][A-Za-z0-9_$]*(\.[A-Za-z_][A-Za-z0-9_$]*)*$/;

const invalid = (message) => new AppError(422, 'INVALID_APK', message);

/** List entry names from the ZIP central directory without extracting anything (zip-bomb safe). */
async function readZipEntries(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 22) throw invalid('The file is too small to be an APK.');

    const tailLen = Math.min(size, 22 + 65535);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);

    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw invalid('This is not a valid ZIP/APK file (no central directory).');

    const total = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || total === 0xffff) throw invalid('ZIP64 packages are not supported.');
    if (total > MAX_ENTRIES || cdSize > MAX_CENTRAL_DIR) throw invalid('The package has too many entries.');
    if (cdOffset + cdSize > size) throw invalid('The ZIP directory is corrupt.');

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);

    const names = [];
    let pos = 0;
    for (let n = 0; n < total; n += 1) {
      if (pos + 46 > cd.length || cd.readUInt32LE(pos) !== 0x02014b50) throw invalid('The ZIP directory is corrupt.');
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      if (pos + 46 + nameLen > cd.length) throw invalid('The ZIP directory is corrupt.');
      names.push(cd.toString('utf8', pos + 46, pos + 46 + nameLen));
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return names;
  } finally {
    await fh.close();
  }
}

function structureOf(names) {
  const abis = new Set();
  for (const n of names) {
    const m = /^lib\/([^/]+)\/[^/]+\.so$/.exec(n);
    if (m) abis.add(m[1]);
  }
  return {
    hasManifest: names.includes('AndroidManifest.xml'),
    hasDex: names.some((n) => /^classes\d*\.dex$/.test(n)),
    libAbis: [...abis].sort()
  };
}

/** Parse `aapt2 dump badging` output. */
function parseBadging(text) {
  const pick = (re) => {
    const m = re.exec(text);
    return m ? m[1] : null;
  };
  const nativeLine = pick(/^native-code:\s*(.+)$/m);
  return {
    packageName: pick(/^package: name='([^']*)'/m),
    versionCode: pick(/^package:[^\n]* versionCode='([^']*)'/m),
    versionName: pick(/^package:[^\n]* versionName='([^']*)'/m),
    minSdk: Number(pick(/^(?:minSdkVersion|sdkVersion):'(\d+)'/m)) || null,
    targetSdk: Number(pick(/^targetSdkVersion:'(\d+)'/m)) || null,
    launchActivity: pick(/^launchable-activity: name='([^']*)'/m),
    label: pick(/^application-label:'([^']*)'/m),
    abis: nativeLine ? [...nativeLine.matchAll(/'([^']+)'/g)].map((m) => m[1]) : [],
    usesGms: /uses-library(?:-not-required)?:'com\.google\.android\.gms/.test(text)
  };
}

function runAapt2(aapt2, file, exec = execFile) {
  return new Promise((resolve, reject) => {
    exec(aapt2, ['dump', 'badging', file], { timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(invalid(`aapt2 could not read this APK: ${String(stderr || err.message).split('\n')[0].slice(0, 200)}`));
      return resolve(String(stdout));
    });
  });
}

/**
 * Validate an uploaded file and describe it. Throws AppError(422) with a clear message for bad files.
 * The package name always comes from aapt2, never from the file name or a hard-coded value.
 */
async function inspectApk(file, { aapt2, targetApiLevel = 30, exec } = {}) {
  const names = await readZipEntries(file);
  const s = structureOf(names);
  if (!s.hasManifest) throw invalid('This ZIP has no AndroidManifest.xml, so it is not an APK.');
  if (!s.hasDex && s.libAbis.length === 0) throw invalid('This package contains no code (no classes.dex). Split/bundle packages (.apks/.xapk) are not supported.');
  if (!aapt2) throw new AppError(503, 'APK_TOOLS_MISSING', 'aapt2 (Android build-tools) is required to detect the package name.');

  const b = parseBadging(await runAapt2(aapt2, file, exec));
  if (!b.packageName || !PACKAGE_RE.test(b.packageName)) throw invalid('Could not read a valid package name from this APK.');
  if (b.launchActivity && !ACTIVITY_RE.test(b.launchActivity)) throw invalid('The launcher activity name in this APK is not valid.');

  const abis = b.abis.length ? b.abis : s.libAbis;
  const warnings = [];
  const hasX86 = abis.some((a) => a === 'x86_64' || a === 'x86');
  const hasArm = abis.some((a) => a.startsWith('arm'));
  if (abis.length > 0 && !hasX86 && hasArm) {
    warnings.push('This APK only contains ARM native libraries. On an x86_64 emulator it needs ARM translation (Android 11+ Google system images); the install may fail otherwise.');
  }
  if (b.minSdk && b.minSdk > targetApiLevel) {
    warnings.push(`This APK needs Android API ${b.minSdk} but the emulator image is API ${targetApiLevel}. Use a newer system image.`);
  }
  if (b.usesGms) warnings.push('This APK depends on Google Play services, which a plain emulator image may lack.');
  if (!b.launchActivity) warnings.push('No launcher activity was found; the game will be started through the launcher intent instead.');

  return { ...b, abis, warnings };
}

module.exports = { inspectApk, readZipEntries, parseBadging, structureOf, PACKAGE_RE, ACTIVITY_RE };
