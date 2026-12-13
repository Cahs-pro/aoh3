'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const { attachSignaling } = require('../src/realtime/signaling');
const { createFrameStreamer } = require('../src/realtime/frameStreamer');
const { buildServices } = require('./helpers');

async function boot(overrides = {}, providerOptions = {}) {
  const svc = buildServices(overrides, providerOptions);
  const server = http.createServer((req, res) => res.end('ok'));
  const streamer = createFrameStreamer({ manager: svc.manager, logger: svc.logger, maxFps: 30 });
  const signaling = attachSignaling({ server, ...svc, streamer });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    ...svc,
    port,
    url: `ws://127.0.0.1:${port}/ws`,
    async stop() {
      streamer.closeAll();
      await svc.manager.stopAll();
      await signaling.close();
      await new Promise((r) => {
        server.close(r);
        server.closeAllConnections();
      });
    }
  };
}

/** A tiny client that queues messages and records the close event. */
function client(url, options) {
  const ws = new WebSocket(url, options);
  const queue = [];
  const waiters = [];
  const c = { ws, closed: null };
  ws.on('message', (d, isBinary) => {
    if (isBinary) return; // binary frames are collected separately by the test that needs them
    const msg = JSON.parse(d.toString());
    const w = waiters.shift();
    if (w) w(msg);
    else queue.push(msg);
  });
  c.next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise((r) => waiters.push(r)));
  c.opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
    ws.once('unexpected-response', (req, res) => reject(Object.assign(new Error('rejected'), { status: res.statusCode })));
  });
  c.whenClosed = new Promise((resolve) =>
    ws.once('close', (code, reason) => {
      c.closed = { code, reason: reason.toString() };
      resolve(c.closed);
    })
  );
  return c;
}

function newSession(s) {
  const session = s.sessions.create({ ip: '127.0.0.1' });
  return { session, token: s.tokens.issue({ sid: session.id, ttlMs: 60000 }).token };
}

test('ws: hello, auth, ready, ping/pong, status', async () => {
  const s = await boot({}, { canStart: false });
  try {
    const { token, session } = newSession(s);
    const c = client(s.url);
    await c.opened;
    assert.equal((await c.next()).type, 'hello');
    c.ws.send(JSON.stringify({ type: 'auth', token }));
    const ready = await c.next();
    assert.equal(ready.type, 'ready');
    assert.equal(ready.sessionId, session.id);
    assert.equal(ready.status.state, 'idle');
    assert.equal(ready.status.available, false);

    c.ws.send(JSON.stringify({ type: 'ping', t: 7 }));
    assert.deepEqual(await c.next(), { type: 'pong', t: 7 });
    c.ws.send(JSON.stringify({ type: 'status' }));
    assert.equal((await c.next()).type, 'status');
    c.ws.close();
  } finally {
    await s.stop();
  }
});

test('ws: unauthenticated traffic, bad tokens and bad frames are closed with the documented codes', async () => {
  const s = await boot();
  try {
    const cases = [
      [JSON.stringify({ type: 'status' }), 4401],
      [JSON.stringify({ type: 'auth', token: 'garbage' }), 4401],
      ['not json', 4400],
      [JSON.stringify({ nope: 1 }), 4400]
    ];
    for (const [frame, code] of cases) {
      const c = client(s.url);
      await c.opened;
      c.ws.send(frame);
      assert.equal((await c.whenClosed).code, code, frame);
    }
    const bin = client(s.url);
    await bin.opened;
    bin.ws.send(Buffer.from([1, 2, 3]));
    assert.equal((await bin.whenClosed).code, 4400);
  } finally {
    await s.stop();
  }
});

test('ws: no auth message within the timeout closes the socket', async () => {
  const s = await boot();
  s.config.ws.authTimeoutMs = 50;
  try {
    const c = client(s.url);
    await c.opened;
    assert.equal((await c.whenClosed).code, 4401);
  } finally {
    await s.stop();
  }
});

test('ws: webrtc is reserved, and streaming/input are refused while nothing is running', async () => {
  const s = await boot();
  try {
    const { token } = newSession(s);
    const c = client(s.url);
    await c.opened;
    await c.next();
    c.ws.send(JSON.stringify({ type: 'auth', token }));
    await c.next();
    c.ws.send(JSON.stringify({ type: 'webrtc-offer', sdp: 'x' }));
    assert.equal((await c.next()).code, 'NOT_IMPLEMENTED');
    c.ws.send(JSON.stringify({ type: 'stream-start' }));
    assert.equal((await c.next()).code, 'NOT_RUNNING');
    c.ws.send(JSON.stringify({ type: 'input', kind: 'pointer', action: 'down', id: 1, x: 0.5, y: 0.5 }));
    assert.equal((await c.next()).code, 'NOT_RUNNING');
    c.ws.send(JSON.stringify({ type: 'teleport' }));
    assert.equal((await c.next()).code, 'UNSUPPORTED_MESSAGE');
    c.ws.close();
  } finally {
    await s.stop();
  }
});

test('ws: frames are streamed as binary PNG with frame-info, and input reaches the provider', async () => {
  const s = await boot({}, { startDelayMs: 5 });
  try {
    const { token, session } = newSession(s);
    const frames = [];
    const c = client(s.url);
    c.ws.on('message', (d, isBinary) => { if (isBinary) frames.push(Buffer.from(d)); });
    await c.opened;
    await c.next();
    c.ws.send(JSON.stringify({ type: 'auth', token }));
    await c.next();

    await s.manager.start(session.id);
    let st;
    do { st = (await c.next()).status; } while (st.state !== 'running');

    c.ws.send(JSON.stringify({ type: 'stream-start' }));
    const info = await c.next();
    assert.deepEqual(info, { type: 'frame-info', width: 4, height: 2 });
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(frames.length >= 1);
    assert.equal(frames[0][0], 1, 'first byte marks a PNG frame');
    assert.equal(frames[0].subarray(1, 5).toString('hex'), '89504e47');
    assert.equal(frames.length, 1, 'unchanged screen is not re-sent');

    c.ws.send(JSON.stringify({ type: 'input', kind: 'pointer', action: 'down', id: 1, x: 0.25, y: 0.75 }));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(s.provider.inputs.length, 1);
    assert.equal(s.provider.inputs[0].sessionId, session.id);

    c.ws.send(JSON.stringify({ type: 'stream-stop' }));
    await new Promise((r) => setTimeout(r, 30));
    const before = s.provider.frames;
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(s.provider.frames, before, 'capture loop stops when nobody is watching');
    c.ws.close();
  } finally {
    await s.stop();
  }
});

test('ws: emulator state changes are pushed; ending the session closes the socket with 4403', async () => {
  const s = await boot({}, { startDelayMs: 30 });
  try {
    const { token, session } = newSession(s);
    const c = client(s.url);
    await c.opened;
    await c.next();
    c.ws.send(JSON.stringify({ type: 'auth', token }));
    await c.next();

    await s.manager.start(session.id);
    const seen = [];
    while (!seen.includes('running')) seen.push((await c.next()).status.state);
    assert.deepEqual(seen.slice(0, 2), ['starting', 'booting']);

    s.sessions.destroy(session.id, 'logout');
    // Status pushes for the emulator shutting down (stopping, idle) may precede session-ended.
    let ended = await c.next();
    while (ended.type === 'status') ended = await c.next();
    assert.deepEqual(ended, { type: 'session-ended', reason: 'logout' });
    assert.equal((await c.whenClosed).code, 4403);
  } finally {
    await s.stop();
  }
});

test('ws: foreign Origin is refused, same-origin and allow-listed origins are accepted, unknown paths 404', async () => {
  const s = await boot({ ALLOWED_ORIGINS: 'https://me.github.io' });
  try {
    const evil = client(s.url, { origin: 'https://evil.example' });
    await assert.rejects(evil.opened, (e) => e.status === 403);

    const allowed = client(s.url, { origin: 'https://me.github.io' });
    await allowed.opened;
    allowed.ws.close();

    const same = client(s.url, { origin: `http://127.0.0.1:${s.port}` });
    await same.opened;
    same.ws.close();

    const wrongPath = client(`ws://127.0.0.1:${s.port}/other`);
    await assert.rejects(wrongPath.opened, (e) => e.status === 404);
  } finally {
    await s.stop();
  }
});

test('ws: per-session socket cap and message flood protection', async () => {
  const s = await boot();
  s.config.ws.maxPerSession = 1;
  s.config.ws.messagesPerSecond = 5;
  try {
    const { token } = newSession(s);
    const a = client(s.url);
    await a.opened;
    await a.next();
    a.ws.send(JSON.stringify({ type: 'auth', token }));
    await a.next();

    const b = client(s.url);
    await b.opened;
    await b.next();
    b.ws.send(JSON.stringify({ type: 'auth', token }));
    assert.equal((await b.whenClosed).code, 4409);

    for (let i = 0; i < 20; i += 1) a.ws.send(JSON.stringify({ type: 'ping', t: i }));
    assert.equal((await a.whenClosed).code, 4429);
  } finally {
    await s.stop();
  }
});
