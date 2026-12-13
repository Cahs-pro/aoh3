'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const BACKEND_DIR = path.resolve(__dirname, '..');
const ROOT_DIR = path.resolve(BACKEND_DIR, '..');

function loadEnvFiles() {
  // process.loadEnvFile never overrides variables that are already set.
  for (const file of [path.join(ROOT_DIR, '.env'), path.join(BACKEND_DIR, '.env')]) {
    if (fs.existsSync(file) && typeof process.loadEnvFile === 'function') {
      process.loadEnvFile(file);
    }
  }
}

function str(env, key, fallback) {
  const v = env[key];
  return v === undefined || v === '' ? fallback : v;
}

function int(env, key, fallback, { min = -Infinity, max = Infinity } = {}) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`${key} must be an integer between ${min} and ${max} (got "${raw}")`);
  }
  return n;
}

function bool(env, key, fallback) {
  const raw = env[key];
  if (raw === undefined || raw === '') return fallback;
  const v = String(raw).toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  throw new Error(`${key} must be true or false (got "${raw}")`);
}

function list(env, key) {
  return String(env[key] || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeOrigin(value) {
  if (value === '*') return '*';
  try {
    return new URL(value).origin;
  } catch {
    throw new Error(`ALLOWED_ORIGINS contains an invalid origin: "${value}"`);
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/**
 * Build the runtime configuration from environment variables.
 * Throws a descriptive Error on invalid values so the server refuses to start misconfigured.
 */
function loadConfig({ env = process.env, loadFiles = false } = {}) {
  if (loadFiles) loadEnvFiles();

  const pkg = readJson(path.join(BACKEND_DIR, 'package.json'));
  const emulatorDefaults = readJson(path.join(ROOT_DIR, 'config', 'emulator.json'));

  const nodeEnv = str(env, 'NODE_ENV', 'development');
  const production = nodeEnv === 'production';

  let secret = str(env, 'SESSION_SECRET', '');
  let secretGenerated = false;
  if (!secret) {
    if (production) {
      throw new Error('SESSION_SECRET is required when NODE_ENV=production (at least 32 characters).');
    }
    secret = crypto.randomBytes(32).toString('hex');
    secretGenerated = true;
  } else if (secret.length < 32) {
    throw new Error('SESSION_SECRET must be at least 32 characters long.');
  }

  const logLevel = str(env, 'LOG_LEVEL', 'info');
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    throw new Error(`LOG_LEVEL must be debug, info, warn or error (got "${logLevel}")`);
  }

  const MiB = 1024 * 1024;
  const minute = 60 * 1000;

  return {
    name: 'AoH3 Cloud Emulator',
    version: pkg.version,
    nodeEnv,
    production,
    /** Highest development phase that is implemented in this build. */
    phase: 6,
    logLevel,

    host: str(env, 'HOST', '127.0.0.1'),
    port: int(env, 'PORT', 3000, { min: 1, max: 65535 }),
    /** Number of reverse-proxy hops to trust for X-Forwarded-For. 0 = none (default). */
    trustProxy: int(env, 'TRUST_PROXY', 0, { min: 0, max: 5 }),

    allowedOrigins: list(env, 'ALLOWED_ORIGINS').map(normalizeOrigin),
    serveFrontend: bool(env, 'SERVE_FRONTEND', true),
    frontendDir: path.join(ROOT_DIR, 'frontend'),

    secret,
    secretGenerated,
    accessCode: str(env, 'ACCESS_CODE', '') || null,

    session: {
      idleMs: int(env, 'SESSION_IDLE_MINUTES', 20, { min: 1, max: 1440 }) * minute,
      maxMs: int(env, 'SESSION_MAX_MINUTES', 120, { min: 1, max: 1440 }) * minute,
      maxSessions: int(env, 'MAX_SESSIONS', 4, { min: 1, max: 100 }),
      maxPerIp: int(env, 'MAX_SESSIONS_PER_IP', 2, { min: 1, max: 100 })
    },

    upload: {
      maxBytes: int(env, 'MAX_UPLOAD_MB', 300, { min: 1, max: 2048 }) * MiB,
      dir: str(env, 'UPLOAD_DIR', path.join(os.tmpdir(), 'aoh3-uploads'))
    },

    emulator: {
      sdkRoot: str(env, 'ANDROID_SDK_ROOT', str(env, 'ANDROID_HOME', null)),
      maxConcurrent: int(env, 'MAX_EMULATORS', 1, { min: 1, max: 16 }),
      /** Port of the private ADB server this project starts (never the default 5037). */
      adbPort: int(env, 'ADB_SERVER_PORT', 5038, { min: 1024, max: 65535 }),
      /** First emulator console port; each slot uses basePort + 2*slot (console) and +1 (adb). */
      basePort: int(env, 'EMULATOR_BASE_PORT', 5554, { min: 5554, max: 5584 }),
      avd: emulatorDefaults.avd,
      screen: emulatorDefaults.screen,
      timeouts: emulatorDefaults.timeouts
    },

    stream: {
      maxFps: int(env, 'STREAM_MAX_FPS', 5, { min: 1, max: 30 })
    },

    limits: {
      apiPerMinute: int(env, 'RATE_LIMIT_API_PER_MIN', 120, { min: 1 }),
      sessionCreatePerMinute: int(env, 'RATE_LIMIT_SESSION_PER_MIN', 10, { min: 1 }),
      emulatorStartPerMinute: int(env, 'RATE_LIMIT_START_PER_MIN', 5, { min: 1 }),
      uploadPerHour: int(env, 'RATE_LIMIT_UPLOAD_PER_HOUR', 10, { min: 1 })
    },

    ws: {
      authTimeoutMs: 5000,
      maxPayload: 64 * 1024,
      maxConnections: 200,
      maxPerIp: 6,
      maxPerSession: 2,
      messagesPerSecond: 100,
      heartbeatMs: 30000
    }
  };
}

module.exports = { loadConfig, ROOT_DIR, BACKEND_DIR };
