'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const health = require('../src/routes/health');
const sessionRoutes = require('../src/routes/session');
const emulatorRoutes = require('../src/routes/emulator');
const uploadRoutes = require('../src/routes/upload');
const { AdbEmulatorProvider } = require('../src/emulator/adbProvider');
const { EmulatorManager } = require('../src/emulator/manager');
const { silentLogger } = require('../src/logger');
const { buildServices, RecordingRouter, call } = require('./helpers');

function setup(overrides, providerOptions) {
  const svc = buildServices(overrides, providerOptions);
  const router = new RecordingRouter();
  for (const mod of [health, sessionRoutes, emulatorRoutes, uploadRoutes]) mod.register(router, svc);
  return { svc, router };
}

async function login(router, body) {
  const res = await call(router, 'POST', '/session', { body });
  return { res, auth: res.body && res.body.token ? { Authorization: `Bearer ${res.body.token}` } : {} };
}

test('health is public and exposes only safe fields', async () => {
  const { router } = setup({}, { canStart: false });
  const res = await call(router, 'GET', '/health');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.phase, 6);
  assert.equal(res.body.emulator.available, false);
  assert.equal(res.body.features.upload, false);
  assert.equal(res.body.auth.accessCodeRequired, false);
  assert.ok(res.body.limits.maxUploadBytes > 0);
  assert.ok(!JSON.stringify(res.body).includes('secret'));
});

test('protected endpoints reject missing, malformed and forged tokens', async () => {
  const { router } = setup();
  for (const [method, path] of [['GET', '/session'], ['GET', '/emulator/status'], ['POST', '/emulator/start'], ['POST', '/emulator/stop'], ['POST', '/upload']]) {
    const none = await call(router, method, path);
    assert.equal(none.statusCode, 401, `${method} ${path} without token`);
    const bad = await call(router, method, path, { headers: { Authorization: 'Bearer abc.def' } });
    assert.equal(bad.statusCode, 401, `${method} ${path} with forged token`);
    assert.equal(bad.body.error.code, 'SESSION_INVALID');
  }
});

test('session lifecycle: create, validate, delete, then token is dead', async () => {
  const { router, svc } = setup();
  const { res, auth } = await login(router);
  assert.equal(res.statusCode, 201);
  assert.equal(svc.sessions.size, 1);

  assert.equal((await call(router, 'GET', '/session', { headers: auth })).statusCode, 200);
  assert.equal((await call(router, 'DELETE', '/session', { headers: auth })).statusCode, 204);
  assert.equal(svc.sessions.size, 0);
  assert.equal((await call(router, 'GET', '/session', { headers: auth })).statusCode, 401);
});

test('access code is enforced when configured', async () => {
  const { router } = setup({ ACCESS_CODE: 'open-sesame' });
  assert.equal((await call(router, 'POST', '/session', { body: {} })).body.error.code, 'ACCESS_CODE_REQUIRED');
  assert.equal((await call(router, 'POST', '/session', { body: { accessCode: 'nope' } })).body.error.code, 'ACCESS_CODE_INVALID');
  assert.equal((await call(router, 'POST', '/session', { body: { accessCode: 123 } })).statusCode, 401);
  assert.equal((await call(router, 'POST', '/session', { body: { accessCode: 'open-sesame' } })).statusCode, 201);
  const h = await call(router, 'GET', '/health');
  assert.equal(h.body.auth.accessCodeRequired, true);
});

test('session creation is rate limited', async () => {
  const { router } = setup({ RATE_LIMIT_SESSION_PER_MIN: '2', MAX_SESSIONS_PER_IP: '50', MAX_SESSIONS: '50' });
  assert.equal((await call(router, 'POST', '/session')).statusCode, 201);
  assert.equal((await call(router, 'POST', '/session')).statusCode, 201);
  const third = await call(router, 'POST', '/session');
  assert.equal(third.statusCode, 429);
  assert.ok(third.headers['retry-after']);
});

test('emulator start with an unavailable provider answers 503 with reasons, and never claims running', async () => {
  const { router } = setup({}, { canStart: false });
  const { auth } = await login(router);
  const start = await call(router, 'POST', '/emulator/start', { headers: auth, body: {} });
  assert.equal(start.statusCode, 503);
  assert.equal(start.body.error.code, 'EMULATOR_UNAVAILABLE');
  assert.ok(start.body.error.details.reasons.length > 0);

  const status = await call(router, 'GET', '/emulator/status', { headers: auth });
  assert.equal(status.statusCode, 200);
  assert.equal(status.body.state, 'idle');
  assert.equal(status.body.available, false);
  assert.equal(status.body.features.streaming, false);
  assert.equal(status.body.features.upload, false);
});

test('emulator start validates apkId and returns 202 with a working provider; stop is idempotent', async () => {
  const { router, svc } = setup({}, { startDelayMs: 200 });
  const { auth } = await login(router);
  const bad = await call(router, 'POST', '/emulator/start', { headers: auth, body: { apkId: '../../etc/passwd' } });
  assert.equal(bad.statusCode, 400);

  const ok = await call(router, 'POST', '/emulator/start', { headers: auth, body: { apkId: 'abcdEFGH12345678' } });
  assert.equal(ok.statusCode, 202);
  assert.ok(['starting', 'booting'].includes(ok.body.state));
  assert.equal((await call(router, 'POST', '/emulator/start', { headers: auth, body: {} })).statusCode, 409);

  assert.equal((await call(router, 'POST', '/emulator/stop', { headers: auth })).body.state, 'idle');
  assert.equal((await call(router, 'POST', '/emulator/stop', { headers: auth })).body.state, 'idle');
  await svc.manager.stopAll();
});

test('upload is refused (503) while the server has no Android tools, and size-checked first otherwise', async () => {
  const off = setup({}, { canStart: false });
  const { auth: a1 } = await login(off.router);
  const r1 = await call(off.router, 'POST', '/upload', { headers: a1, raw: Buffer.from('x') });
  assert.equal(r1.statusCode, 503);
  assert.equal(r1.body.error.code, 'UPLOAD_UNAVAILABLE');

  const { router } = setup({ MAX_UPLOAD_MB: '1' });
  const { auth } = await login(router);
  const big = await call(router, 'POST', '/upload', { headers: { ...auth, 'Content-Length': String(2 * 1024 * 1024) }, raw: Buffer.from('x') });
  assert.equal(big.statusCode, 413);
});

test('upload stores the APK, returns metadata without server paths, and start then requires it', async () => {
  const svc = buildServices({}, { startDelayMs: 100 }, undefined, { useUploads: true });
  const router = new RecordingRouter();
  for (const mod of [health, sessionRoutes, emulatorRoutes, uploadRoutes]) mod.register(router, svc);
  const { auth } = await login(router);

  const noApk = await call(router, 'POST', '/emulator/start', { headers: auth, body: {} });
  assert.equal(noApk.statusCode, 400);
  assert.equal(noApk.body.error.code, 'NO_APK');

  const up = await call(router, 'POST', '/upload', { headers: auth, url: '/upload?name=..%2F..%2Fevil%0A.apk', raw: Buffer.from('PK-fake') });
  assert.equal(up.statusCode, 201);
  assert.equal(up.body.apk.packageName, 'com.example.game');
  assert.ok(!JSON.stringify(up.body).includes(svc.uploads.dir), 'must not leak server paths');
  assert.ok(!/[\\/]/.test(up.body.apk.name), 'display name has no path parts');

  const start = await call(router, 'POST', '/emulator/start', { headers: auth, body: { apkId: up.body.apk.id } });
  assert.equal(start.statusCode, 202);
  assert.equal(start.body.apk.packageName, 'com.example.game');
  const busy = await call(router, 'POST', '/upload', { headers: auth, raw: Buffer.from('PK-fake') });
  assert.equal(busy.statusCode, 409);
  await svc.manager.stopAll();
});

test('with Android tools missing the real provider can never start an emulator', async () => {
  const svc = buildServices();
  const probe = { get: async () => ({ ok: false, checks: [{ id: 'adb', label: 'ADB', required: true, ok: false, hint: 'Install platform-tools.' }] }) };
  const provider = new AdbEmulatorProvider({ config: svc.config, probe, uploads: svc.uploads, logger: silentLogger });
  const manager = new EmulatorManager({ provider, sessions: svc.sessions, maxConcurrent: 1, logger: silentLogger });
  const desc = await manager.describe();
  assert.equal(desc.canStart, false);
  assert.deepEqual(desc.features, { upload: false, streaming: false, input: false });
  assert.equal(desc.reasons[0].code, 'ENV_ADB');
  await assert.rejects(manager.start('s1'), (e) => e.code === 'EMULATOR_UNAVAILABLE');
});
