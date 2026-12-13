'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { inspectApk, readZipEntries, parseBadging } = require('../src/apk/inspector');
const { UploadStore, sanitizeName } = require('../src/uploads/uploadStore');
const { InputMapper } = require('../src/emulator/input');
const { makeZip, tmpDir } = require('./helpers');
const { silentLogger } = require('../src/logger');

const BADGING = `package: name='com.example.aoh3' versionCode='12' versionName='1.9' compileSdkVersion='33'
sdkVersion:'21'
targetSdkVersion:'33'
application-label:'Age of History 3'
launchable-activity: name='com.example.aoh3.AndroidLauncher'  label='' icon=''
native-code: 'arm64-v8a' 'armeabi-v7a'
`;

function fakeAapt2(output) {
  const dir = tmpDir('aapt2-');
  const file = path.join(dir, 'aapt2');
  fs.writeFileSync(file, `#!/bin/sh\ncat <<'EOT'\n${output}EOT\n`, { mode: 0o755 });
  return file;
}
function writeApk(entries) {
  const f = path.join(tmpDir('apk-'), 'x.apk');
  fs.writeFileSync(f, makeZip(entries));
  return f;
}
const GOOD = { 'AndroidManifest.xml': 'm', 'classes.dex': 'd', 'lib/arm64-v8a/libgdx.so': 's', 'lib/armeabi-v7a/libgdx.so': 's' };
const posix = process.platform !== 'win32';

test('parseBadging extracts package, version, sdk, activity, abis', () => {
  const b = parseBadging(BADGING);
  assert.equal(b.packageName, 'com.example.aoh3');
  assert.equal(b.versionName, '1.9');
  assert.equal(b.minSdk, 21);
  assert.equal(b.targetSdk, 33);
  assert.equal(b.launchActivity, 'com.example.aoh3.AndroidLauncher');
  assert.equal(b.label, 'Age of History 3');
  assert.deepEqual(b.abis, ['arm64-v8a', 'armeabi-v7a']);
});

test('readZipEntries lists names and rejects non-zip / corrupt files', async () => {
  assert.deepEqual(await readZipEntries(writeApk(GOOD)), Object.keys(GOOD));
  const junk = path.join(tmpDir('junk-'), 'a.apk');
  fs.writeFileSync(junk, Buffer.alloc(500, 7));
  await assert.rejects(readZipEntries(junk), (e) => e.status === 422);
  const tiny = path.join(tmpDir('junk-'), 'b.apk');
  fs.writeFileSync(tiny, 'PK');
  await assert.rejects(readZipEntries(tiny), (e) => e.code === 'INVALID_APK');
});

test('inspectApk detects the package from aapt2 and warns about ARM-only libraries', { skip: !posix }, async () => {
  const meta = await inspectApk(writeApk(GOOD), { aapt2: fakeAapt2(BADGING), targetApiLevel: 30 });
  assert.equal(meta.packageName, 'com.example.aoh3');
  assert.deepEqual(meta.abis, ['arm64-v8a', 'armeabi-v7a']);
  assert.ok(meta.warnings.some((w) => /ARM/.test(w)));
  const newer = await inspectApk(writeApk(GOOD), { aapt2: fakeAapt2(BADGING.replace("sdkVersion:'21'", "sdkVersion:'34'")), targetApiLevel: 30 });
  assert.ok(newer.warnings.some((w) => /API 34/.test(w)));
});

test('inspectApk rejects bad structure, missing tools and hostile package names', { skip: !posix }, async () => {
  const aapt2 = fakeAapt2(BADGING);
  await assert.rejects(inspectApk(writeApk({ 'classes.dex': 'd' }), { aapt2 }), /AndroidManifest/);
  await assert.rejects(inspectApk(writeApk({ 'AndroidManifest.xml': 'm' }), { aapt2 }), /no code/);
  await assert.rejects(inspectApk(writeApk(GOOD), { aapt2: null }), (e) => e.status === 503 && e.code === 'APK_TOOLS_MISSING');
  const evil = fakeAapt2(BADGING.replace('com.example.aoh3', 'com.x;reboot'));
  await assert.rejects(inspectApk(writeApk(GOOD), { aapt2: evil }), /valid package name/);
  const evilAct = fakeAapt2(BADGING.replace('com.example.aoh3.AndroidLauncher', 'A; rm -rf /'));
  await assert.rejects(inspectApk(writeApk(GOOD), { aapt2: evilAct }), /activity name/);
});

function store(over = {}) {
  const dir = tmpDir('store-');
  return {
    dir,
    s: new UploadStore({ dir, maxBytes: 100, logger: silentLogger, inspector: async () => ({ packageName: 'com.a.b', abis: [], warnings: [] }), ...over })
  };
}
const stream = (...chunks) => Readable.from(chunks.map((c) => Buffer.from(c)));

test('uploadStore: stores with 0600, hashes, replaces the previous APK, removes with the session', async () => {
  const { dir, s } = store();
  const a = await s.save('sess1', stream('hello'), { name: 'a.apk' });
  assert.equal(a.size, 5);
  assert.equal(a.sha256, require('node:crypto').createHash('sha256').update('hello').digest('hex'));
  const rec = s.get('sess1');
  if (posix) assert.equal(fs.statSync(rec.path).mode & 0o777, 0o600);
  assert.ok(!('path' in a), 'public view has no path');

  const b = await s.save('sess1', stream('world!'), { name: 'b.apk' });
  assert.notEqual(a.id, b.id);
  assert.equal(fs.existsSync(rec.path), false, 'previous file deleted');
  assert.equal(fs.readdirSync(path.join(dir, 'sess1')).length, 1);

  await s.remove('sess1');
  assert.equal(fs.existsSync(path.join(dir, 'sess1')), false);
  assert.equal(s.get('sess1'), null);
});

test('uploadStore: size cap, empty files, inspector failures and concurrency leave nothing behind', async () => {
  const { dir, s } = store();
  await assert.rejects(s.save('s', stream('x'.repeat(60), 'y'.repeat(60)), { name: 'big.apk' }), (e) => e.status === 413);
  await assert.rejects(s.save('s', stream(''), { name: 'e.apk' }), (e) => e.code === 'EMPTY_FILE');
  const bad = store({ inspector: async () => { throw Object.assign(new Error('nope'), { status: 422 }); } });
  await assert.rejects(bad.s.save('s', stream('abc'), { name: 'n.apk' }), /nope/);
  for (const [d, sid] of [[dir, 's'], [bad.dir, 's']]) assert.deepEqual(fs.readdirSync(path.join(d, sid)), []);

  const slow = new Readable({ read() {} });
  const first = s.save('c', slow, { name: 'a.apk' });
  await assert.rejects(s.save('c', stream('z'), { name: 'b.apk' }), (e) => e.status === 409);
  slow.push('ok');
  slow.push(null);
  await first;
});

test('uploadStore: purgeAll wipes orphans and sanitizeName strips paths and control chars', async () => {
  const { dir, s } = store();
  fs.mkdirSync(path.join(dir, 'orphan'));
  fs.writeFileSync(path.join(dir, 'orphan', 'x.apk'), 'x');
  await s.purgeAll();
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(sanitizeName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeName('C:\\evil\\game.apk'), 'game.apk');
  assert.equal(sanitizeName('a\nb\u0000.apk'), 'ab.apk');
  assert.equal(sanitizeName(''), 'app.apk');
  assert.equal(sanitizeName('x'.repeat(500)).length, 100);
});

test('input mapper: tap, long press, swipe, keys, nav; ignores multi-touch and hostile values', () => {
  let t = 0;
  const m = new InputMapper({ now: () => t });
  const size = { width: 1280, height: 720 };
  const ev = (action, x, y, id = 1) => ({ kind: 'pointer', action, id, x, y });

  m.handle(ev('down', 0.5, 0.5), size);
  t = 80;
  assert.deepEqual(m.handle(ev('up', 0.5, 0.5), size), ['input tap 640 360']);

  t = 1000; m.handle(ev('down', 0, 0), size); t = 1700;
  assert.deepEqual(m.handle(ev('up', 0, 0), size), ['input swipe 0 0 0 0 700']);

  t = 2000; m.handle(ev('down', 0.1, 0.1), size); m.handle(ev('move', 0.5, 0.5), size); t = 2300;
  assert.deepEqual(m.handle(ev('up', 0.6, 0.6), size), ['input swipe 128 72 767 431 300']);

  t = 3000; m.handle(ev('down', 0.2, 0.2, 1), size);
  assert.deepEqual(m.handle(ev('down', 0.9, 0.9, 2), size), [], 'second finger ignored');
  assert.deepEqual(m.handle(ev('up', 0.9, 0.9, 2), size), []);
  m.handle(ev('cancel'), size);
  assert.deepEqual(m.handle(ev('up', 0.2, 0.2, 1), size), [], 'cancel clears the gesture');

  assert.deepEqual(m.handle(ev('down', 7, -1), size), [], 'out of range coordinates dropped');
  assert.deepEqual(m.handle(ev('down', 'a; reboot', 0.5), size), []);

  assert.deepEqual(m.handle({ kind: 'key', action: 'down', key: 'a' }, size), ['input text a']);
  assert.deepEqual(m.handle({ kind: 'key', action: 'down', key: 'Backspace' }, size), ['input keyevent 67']);
  assert.deepEqual(m.handle({ kind: 'key', action: 'down', key: ';' }, size), []);
  assert.deepEqual(m.handle({ kind: 'key', action: 'down', key: 'ab; reboot' }, size), []);
  assert.deepEqual(m.handle({ kind: 'key', action: 'up', key: 'a' }, size), []);
  assert.deepEqual(m.handle({ kind: 'nav', name: 'back' }, size), ['input keyevent 4']);
  assert.deepEqual(m.handle({ kind: 'nav', name: '$(reboot)' }, size), []);
});
