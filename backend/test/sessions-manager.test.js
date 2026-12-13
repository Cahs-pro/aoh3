'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SessionStore } = require('../src/sessions/sessionStore');
const { EmulatorManager } = require('../src/emulator/manager');
const { silentLogger } = require('../src/logger');
const { FakeProvider } = require('./helpers');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function store(over = {}, clock) {
  return new SessionStore({ idleMs: 1000, maxMs: 5000, maxSessions: 3, maxPerIp: 2, ...(clock ? { now: clock } : {}), ...over });
}

test('sessions: idle timeout and absolute lifetime', () => {
  let t = 0;
  const s = store({}, () => t);
  const ended = [];
  s.on('ended', (e) => ended.push(e.reason));

  const a = s.create({ ip: '1' });
  t = 900;
  assert.ok(s.touch(a.id));
  t = 1800; // 900ms after the touch: still alive
  assert.ok(s.get(a.id));
  t = 2900; // 1100ms idle
  assert.equal(s.get(a.id), null);
  assert.deepEqual(ended, ['idle-timeout']);

  const b = s.create({ ip: '2' });
  for (let i = 0; i < 6; i += 1) {
    t += 900;
    s.touch(b.id);
  }
  assert.equal(s.get(b.id), null);
  assert.equal(ended[1], 'max-lifetime');
});

test('sessions: global and per-IP caps', () => {
  const s = store();
  s.create({ ip: 'a' });
  s.create({ ip: 'a' });
  assert.throws(() => s.create({ ip: 'a' }), (e) => e.code === 'TOO_MANY_SESSIONS' && e.status === 429);
  s.create({ ip: 'b' });
  assert.throws(() => s.create({ ip: 'c' }), (e) => e.code === 'SERVER_BUSY' && e.status === 503);
});

test('sessions: destroy emits ended once and frees the slot', () => {
  const s = store();
  const ended = [];
  s.on('ended', (e) => ended.push(e.reason));
  const a = s.create({ ip: 'a' });
  assert.equal(s.destroy(a.id, 'logout'), true);
  assert.equal(s.destroy(a.id, 'logout'), false);
  assert.deepEqual(ended, ['logout']);
  assert.equal(s.size, 0);
});

function managerWith(providerOptions, maxConcurrent = 1) {
  const sessions = store({ maxSessions: 10, maxPerIp: 10 });
  const provider = new FakeProvider(providerOptions);
  const manager = new EmulatorManager({ provider, sessions, maxConcurrent, logger: silentLogger });
  return { sessions, provider, manager };
}

test('manager: refuses to start when the provider cannot start, and says why', async () => {
  const { manager } = managerWith({ canStart: false });
  await assert.rejects(manager.start('s1'), (e) => e.status === 503 && e.code === 'EMULATOR_UNAVAILABLE' && e.details.reasons.length === 1);
  assert.equal((await manager.getStatus('s1')).state, 'idle');
});

test('manager: start -> running, duplicate start is 409, stop is idempotent', async () => {
  const { manager, provider } = managerWith({ startDelayMs: 10 });
  const states = [];
  manager.on('state', (e) => states.push(e.status.state));

  const first = await manager.start('s1');
  assert.ok(['starting', 'booting'].includes(first.state));
  await assert.rejects(manager.start('s1'), (e) => e.status === 409);

  await sleep(40);
  assert.equal((await manager.getStatus('s1')).state, 'running');
  assert.deepEqual(states.slice(0, 3), ['starting', 'booting', 'running']);

  assert.equal((await manager.stop('s1')).state, 'idle');
  assert.equal((await manager.stop('s1')).state, 'idle');
  assert.deepEqual(provider.stopped, ['s1']);
});

test('manager: capacity limit across sessions and release after stop', async () => {
  const { manager } = managerWith({ startDelayMs: 1000 }, 1);
  await manager.start('s1');
  await assert.rejects(manager.start('s2'), (e) => e.code === 'CAPACITY_REACHED');
  await manager.stop('s1');
  await manager.start('s2');
  await manager.stopAll();
});

test('manager: stop during boot aborts the start and never reports running', async () => {
  const { manager } = managerWith({ startDelayMs: 500 });
  const states = [];
  manager.on('state', (e) => states.push(e.status.state));
  await manager.start('s1');
  await sleep(10);
  await manager.stop('s1');
  await sleep(20);
  assert.ok(!states.includes('running'));
  assert.equal(states.at(-1), 'idle');
});

test('manager: a failed start becomes an error state with a safe message, then can be retried', async () => {
  const { manager, provider } = managerWith({ failStart: true });
  await manager.start('s1');
  await sleep(20);
  const status = await manager.getStatus('s1');
  assert.equal(status.state, 'error');
  assert.deepEqual(status.error, { code: 'BOOM', message: 'boom for users' });
  assert.ok(provider.stopped.includes('s1'));
  provider.failStart = false;
  await manager.start('s1'); // error state is restartable
  await manager.stopAll();
});

test('manager: ending a session stops its emulator', async () => {
  const { manager, sessions, provider } = managerWith({ startDelayMs: 500 });
  const s = sessions.create({ ip: 'a' });
  await manager.start(s.id);
  sessions.destroy(s.id, 'logout');
  await sleep(30);
  assert.deepEqual(provider.stopped, [s.id]);
  assert.equal((await manager.getStatus(s.id)).state, 'idle');
});
