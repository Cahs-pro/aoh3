'use strict';

const { AppError } = require('../errors');
const { clientIp } = require('./ip');

/**
 * Fixed-window, in-memory rate limiter (per process). Fine for a single-node prototype;
 * move the counters to Redis if the backend is ever scaled horizontally.
 */
function createRateLimiter({
  name,
  windowMs,
  max,
  keyFn = (req) => req.ip || clientIp(req),
  now = Date.now,
  maxKeys = 10000
}) {
  const buckets = new Map(); // key -> { count, resetAt }
  let hits = 0;

  function prune(t) {
    for (const [key, b] of buckets) if (b.resetAt <= t) buckets.delete(key);
    // Hard memory cap: evict oldest entries (Map preserves insertion order).
    while (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value);
  }

  function middleware(req, res, next) {
    const t = now();
    if (++hits % 500 === 0 || buckets.size >= maxKeys) prune(t);

    const key = String(keyFn(req));
    let b = buckets.get(key);
    if (!b || b.resetAt <= t) {
      b = { count: 0, resetAt: t + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;

    const remaining = Math.max(0, max - b.count);
    res.set('RateLimit-Limit', String(max));
    res.set('RateLimit-Remaining', String(remaining));
    res.set('RateLimit-Reset', String(Math.ceil((b.resetAt - t) / 1000)));

    if (b.count > max) {
      const retryAfter = Math.max(1, Math.ceil((b.resetAt - t) / 1000));
      res.set('Retry-After', String(retryAfter));
      return next(
        new AppError(429, 'RATE_LIMITED', `Too many requests (${name}). Try again in ${retryAfter}s.`, { retryAfter })
      );
    }
    return next();
  }

  middleware.size = () => buckets.size;
  return middleware;
}

function createLimiters(config) {
  const minute = 60 * 1000;
  return {
    global: createRateLimiter({ name: 'api', windowMs: minute, max: config.limits.apiPerMinute }),
    sessionCreate: createRateLimiter({ name: 'session', windowMs: minute, max: config.limits.sessionCreatePerMinute }),
    emulatorStart: createRateLimiter({ name: 'emulator-start', windowMs: minute, max: config.limits.emulatorStartPerMinute }),
    upload: createRateLimiter({ name: 'upload', windowMs: 60 * minute, max: config.limits.uploadPerHour })
  };
}

module.exports = { createRateLimiter, createLimiters };
