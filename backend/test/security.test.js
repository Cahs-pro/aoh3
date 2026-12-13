'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTokens, safeEqual } = require('../src/security/tokens');
const { createRateLimiter } = require('../src/security/rateLimiter');
const { isOriginAllowed } = require('../src/security/cors');
const { clientIp } = require('../src/security/ip');
const { loadConfig } = require('../src/config');
const { SECRET } = require('./helpers');

test('tokens: issue and verify round trip', () => {
  const tokens = createTokens(SECRET);
  const { token } = tokens.issue({ sid: 'abc', ttlMs: 1000 });
  const claims = tokens.verify(token);
  assert.equal(claims.sid, 'abc');
});

test('tokens: tampered payload, wrong secret and garbage are rejected', () => {
  const tokens = createTokens(SECRET);
  const { token } = tokens.issue({ sid: 'abc', ttlMs: 1000 });
  const [payload, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ sid: 'other', iat: 0, exp: Date.now() + 99999 })).toString('base64url');
  assert.equal(tokens.verify(`${forged}.${sig}`), null);
  assert.equal(tokens.verify(`${payload}.AAAA`), null);
  assert.equal(createTokens('y'.repeat(40)).verify(token), null);
  for (const bad of [undefined, null, 42, '', 'a.b.c', 'x'.repeat(600)]) assert.equal(tokens.verify(bad), null);
});

test('tokens: expired tokens are rejected', () => {
  let t = 1000;
  const tokens = createTokens(SECRET, { now: () => t });
  const { token } = tokens.issue({ sid: 'abc', ttlMs: 500 });
  assert.ok(tokens.verify(token));
  t = 1500;
  assert.equal(tokens.verify(token), null);
});

test('safeEqual compares correctly regardless of length', () => {
  assert.equal(safeEqual('secret', 'secret'), true);
  assert.equal(safeEqual('secret', 'secreT'), false);
  assert.equal(safeEqual('a', 'a-much-longer-value'), false);
});

function fakeRes() {
  const headers = {};
  return { headers, set: (k, v) => (headers[k] = v) };
}

test('rateLimiter: allows max requests then answers 429 with Retry-After', () => {
  let t = 0;
  const limiter = createRateLimiter({ name: 't', windowMs: 1000, max: 2, now: () => t });
  const req = { ip: '1.1.1.1' };
  const outcomes = [];
  for (let i = 0; i < 3; i += 1) {
    const res = fakeRes();
    limiter(req, res, (err) => outcomes.push({ err, res }));
  }
  assert.equal(outcomes[0].err, undefined);
  assert.equal(outcomes[1].err, undefined);
  assert.equal(outcomes[2].err.status, 429);
  assert.equal(outcomes[2].err.code, 'RATE_LIMITED');
  assert.ok(Number(outcomes[2].res.headers['Retry-After']) >= 1);
  assert.equal(outcomes[1].res.headers['RateLimit-Remaining'], '0');
});

test('rateLimiter: window resets and keys are independent', () => {
  let t = 0;
  const limiter = createRateLimiter({ name: 't', windowMs: 1000, max: 1, now: () => t });
  const hit = (ip) => {
    let result;
    limiter({ ip }, fakeRes(), (err) => (result = err));
    return result;
  };
  assert.equal(hit('a'), undefined);
  assert.ok(hit('a'));
  assert.equal(hit('b'), undefined);
  t = 1001;
  assert.equal(hit('a'), undefined);
});

test('rateLimiter: memory is capped', () => {
  const limiter = createRateLimiter({ name: 't', windowMs: 60000, max: 5, maxKeys: 50 });
  for (let i = 0; i < 500; i += 1) limiter({ ip: `ip-${i}` }, fakeRes(), () => {});
  assert.ok(limiter.size() <= 50);
});

test('isOriginAllowed', () => {
  assert.equal(isOriginAllowed(undefined, 'h', []), true);
  assert.equal(isOriginAllowed('http://localhost:3000', 'localhost:3000', []), true);
  assert.equal(isOriginAllowed('https://evil.example', 'localhost:3000', []), false);
  assert.equal(isOriginAllowed('https://me.github.io', 'localhost:3000', ['https://me.github.io']), true);
  assert.equal(isOriginAllowed('https://anything.example', 'h', ['*']), true);
  assert.equal(isOriginAllowed('not a url', 'h', ['*']), false);
});

test('clientIp ignores X-Forwarded-For unless hops are trusted', () => {
  const req = { headers: { 'x-forwarded-for': '9.9.9.9, 8.8.8.8' }, socket: { remoteAddress: '10.0.0.5' } };
  assert.equal(clientIp(req, 0), '10.0.0.5');
  assert.equal(clientIp(req, 1), '8.8.8.8');
  assert.equal(clientIp(req, 2), '9.9.9.9');
  assert.equal(clientIp(req, 5), '9.9.9.9');
});

test('config: defaults are safe and invalid values are rejected', () => {
  const cfg = loadConfig({ env: {} });
  assert.equal(cfg.host, '127.0.0.1');
  assert.equal(cfg.port, 3000);
  assert.equal(cfg.secretGenerated, true);
  assert.equal(cfg.phase, 6);
  assert.throws(() => loadConfig({ env: { PORT: 'abc' } }), /PORT/);
  assert.throws(() => loadConfig({ env: { SESSION_SECRET: 'short' } }), /32/);
  assert.throws(() => loadConfig({ env: { NODE_ENV: 'production' } }), /SESSION_SECRET/);
  assert.throws(() => loadConfig({ env: { ALLOWED_ORIGINS: 'nope' } }), /ALLOWED_ORIGINS/);
  assert.deepEqual(loadConfig({ env: { ALLOWED_ORIGINS: 'https://a.example/path, https://b.example' } }).allowedOrigins, [
    'https://a.example',
    'https://b.example'
  ]);
});
