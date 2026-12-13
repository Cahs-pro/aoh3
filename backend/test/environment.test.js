'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { detectEnvironment, createEnvironmentProbe, publicCheck, reasonsFromChecks } = require('../src/emulator/environment');
const { testConfig } = require('./helpers');

test('environment: a missing SDK is reported as failing checks with hints, not paths', async () => {
  const cfg = testConfig({ ANDROID_SDK_ROOT: path.join(os.tmpdir(), 'definitely-not-an-sdk-dir') });
  const saved = process.env.PATH;
  process.env.PATH = ''; // make sure nothing is picked up from the host
  let env;
  try {
    env = await detectEnvironment(cfg);
  } finally {
    process.env.PATH = saved;
  }
  assert.equal(env.ok, false);
  const byId = Object.fromEntries(env.checks.map((c) => [c.id, c]));
  for (const id of ['sdk', 'adb', 'emulator', 'avdmanager', 'aapt2']) assert.equal(byId[id].ok, false, id);

  const reasons = reasonsFromChecks(env.checks);
  assert.ok(reasons.find((r) => r.code === 'ENV_SDK'));
  const pub = JSON.stringify(env.checks.map(publicCheck));
  assert.ok(!pub.includes('definitely-not-an-sdk-dir'), 'public view must not leak local paths');
});

test('environment: finds fake SDK tools laid out like a real SDK and runs adb version', async (t) => {
  if (process.platform === 'win32') return t.skip('shell-script fakes are POSIX only');
  const sdk = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-sdk-'));
  const put = (rel, body) => {
    const file = path.join(sdk, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body, { mode: 0o755 });
  };
  put('platform-tools/adb', '#!/bin/sh\necho "Android Debug Bridge version 1.0.41"\n');
  put('emulator/emulator', '#!/bin/sh\nexit 0\n');
  put('cmdline-tools/latest/bin/avdmanager', '#!/bin/sh\nexit 0\n');
  put('build-tools/34.0.0/aapt2', '#!/bin/sh\nexit 0\n');
  put('build-tools/9.0.0/aapt2', '#!/bin/sh\nexit 0\n');

  const env = await detectEnvironment(testConfig({ ANDROID_SDK_ROOT: sdk }));
  const byId = Object.fromEntries(env.checks.map((c) => [c.id, c]));
  for (const id of ['sdk', 'adb', 'emulator', 'avdmanager', 'aapt2']) assert.equal(byId[id].ok, true, id);
  assert.match(byId.adb.detail, /1\.0\.41/);
  assert.match(byId.aapt2.detail, /34\.0\.0/, 'newest build-tools version wins (34 > 9)');
  fs.rmSync(sdk, { recursive: true, force: true });
});

test('environment probe caches results and de-duplicates concurrent calls', async () => {
  let calls = 0;
  let t = 0;
  const probe = createEnvironmentProbe({
    config: {},
    ttlMs: 1000,
    now: () => t,
    detect: async () => ({ checkedAt: t, ok: false, checks: [], n: ++calls })
  });
  const [a, b] = await Promise.all([probe.get(), probe.get()]);
  assert.equal(a, b);
  assert.equal(calls, 1);
  await probe.get();
  assert.equal(calls, 1);
  t = 1500;
  await probe.get();
  assert.equal(calls, 2);
  await probe.get({ force: true });
  assert.equal(calls, 3);
});
