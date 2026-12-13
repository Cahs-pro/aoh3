'use strict';

const { loadConfig } = require('../src/config');
const { silentLogger } = require('../src/logger');
const { errorHandler } = require('../src/errors');
const { createTokens } = require('../src/security/tokens');
const { createLimiters } = require('../src/security/rateLimiter');
const { createRequireSession } = require('../src/security/auth');
const { SessionStore } = require('../src/sessions/sessionStore');
const { EmulatorManager } = require('../src/emulator/manager');
const { EmulatorProvider } = require('../src/emulator/provider');
const { UploadStore } = require('../src/uploads/uploadStore');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n += 1) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal valid PNG of a given size (solid black). */
function makePng(width = 4, height = 2) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Build a ZIP with stored (uncompressed) entries: enough to exercise the central-directory reader. */
function makeZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const nameBuf = Buffer.from(name);
    const data = Buffer.from(content);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc32(data), 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt32LE(crc32(data), 16);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, data);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const tmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));


const SECRET = 'x'.repeat(40);

function testConfig(overrides = {}) {
  const cfg = loadConfig({ env: { SESSION_SECRET: SECRET, ...overrides } });
  return cfg;
}

/** Test double. Lives only in tests: it is never wired into server.js and the UI cannot reach it. */
class FakeProvider extends EmulatorProvider {
  constructor({ canStart = true, startDelayMs = 0, failStart = false } = {}) {
    super();
    this.inputs = [];
    this.frames = 0;
    this.canStart = canStart;
    this.startDelayMs = startDelayMs;
    this.failStart = failStart;
    this.started = [];
    this.stopped = [];
  }

  async describe() {
    return {
      name: 'fake',
      canStart: this.canStart,
      reasons: this.canStart ? [] : [{ code: 'FAKE_UNAVAILABLE', message: 'fake provider unavailable' }],
      checks: [],
      features: { upload: this.canStart, streaming: this.canStart, input: this.canStart }
    };
  }

  async start({ sessionId, signal, onState }) {
    this.started.push(sessionId);
    onState('booting');
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, this.startDelayMs);
      signal.addEventListener('abort', () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      });
    });
    if (this.failStart) throw Object.assign(new Error('boom'), { code: 'BOOM', publicMessage: 'boom for users' });
  }

  async stop(sessionId) {
    this.stopped.push(sessionId);
  }

  async captureFrame() {
    this.frames += 1;
    return { png: makePng(4, 2), width: 4, height: 2 };
  }

  async sendInput(sessionId, event) {
    this.inputs.push({ sessionId, event });
  }
}

function buildServices(overrides = {}, providerOptions = {}, clock, { useUploads = false } = {}) {
  const config = testConfig(overrides);
  const sessions = new SessionStore({ ...config.session, ...(clock ? { now: clock } : {}) });
  const tokens = createTokens(config.secret, clock ? { now: clock } : {});
  const provider = new FakeProvider(providerOptions);
  const uploads = new UploadStore({
    dir: tmpDir('aoh3-up-'),
    maxBytes: config.upload.maxBytes,
    logger: silentLogger,
    inspector: async () => ({ packageName: 'com.example.game', versionName: '1.0', launchActivity: 'com.example.game.Main', label: 'Game', minSdk: 21, targetSdk: 33, abis: ['x86_64'], warnings: [] })
  });
  const manager = new EmulatorManager({ provider, sessions, maxConcurrent: config.emulator.maxConcurrent, logger: silentLogger, uploads: useUploads ? uploads : null });
  const limiters = createLimiters(config);
  const requireSession = createRequireSession({ tokens, sessions });
  return { config, sessions, tokens, provider, manager, limiters, requireSession, uploads, logger: silentLogger };
}

class RecordingRouter {
  constructor() {
    this.routes = [];
  }
  get(path, ...handlers) {
    this.routes.push({ method: 'GET', path, handlers });
  }
  post(path, ...handlers) {
    this.routes.push({ method: 'POST', path, handlers });
  }
  delete(path, ...handlers) {
    this.routes.push({ method: 'DELETE', path, handlers });
  }
}

function mockRes(done) {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(k, v) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
    json(obj) {
      this.body = obj;
      this.headersSent = true;
      done();
      return this;
    },
    end() {
      this.headersSent = true;
      done();
      return this;
    }
  };
  return res;
}

/** Execute a registered route's handler chain the way Express would (minus Express itself). */
function call(router, method, path, { headers = {}, body, ip = '10.0.0.1', url, raw } = {}) {
  const route = router.routes.find((r) => r.method === method && r.path === path);
  if (!route) throw new Error(`No route ${method} ${path}`);
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

  return new Promise((resolve) => {
    const base = raw ? Object.assign(Readable.from([raw]), {}) : {};
    const req = Object.assign(base, { method, path, url: url || path, headers: lower, body, ip, socket: { remoteAddress: ip } });
    const res = mockRes(() => resolve(res));
    let i = 0;
    const next = (err) => {
      if (err) return errorHandler(silentLogger)(err, req, res, () => {});
      const handler = route.handlers[i++];
      if (!handler) return resolve(res);
      try {
        const r = handler(req, res, next);
        if (r && typeof r.catch === 'function') r.catch(next);
      } catch (e) {
        next(e);
      }
      return undefined;
    };
    next();
  });
}

module.exports = { testConfig, FakeProvider, buildServices, RecordingRouter, call, SECRET, makePng, makeZip, tmpDir, crc32 };
