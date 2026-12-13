'use strict';

const http = require('node:http');
const { loadConfig } = require('./src/config');
const { createLogger } = require('./src/logger');
const { createTokens } = require('./src/security/tokens');
const { createLimiters } = require('./src/security/rateLimiter');
const { SessionStore } = require('./src/sessions/sessionStore');
const { createEnvironmentProbe } = require('./src/emulator/environment');
const { createProvider } = require('./src/emulator/provider');
const { EmulatorManager } = require('./src/emulator/manager');
const { createApp } = require('./src/app');
const { attachSignaling } = require('./src/realtime/signaling');
const { createFrameStreamer } = require('./src/realtime/frameStreamer');
const { UploadStore } = require('./src/uploads/uploadStore');
const { inspectApk } = require('./src/apk/inspector');

/** `overrides.probe` exists so tests can substitute the environment probe. */
function buildServer(config, logger, overrides = {}) {
  const tokens = createTokens(config.secret);
  const limiters = createLimiters(config);
  const sessions = new SessionStore(config.session);
  const probe = overrides.probe || createEnvironmentProbe({ config });
  const uploads = new UploadStore({
    dir: config.upload.dir,
    maxBytes: config.upload.maxBytes,
    logger,
    inspector: async (file) => {
      const env = await probe.get();
      const aapt2 = env.checks.find((c) => c.id === 'aapt2');
      return inspectApk(file, { aapt2: aapt2 && aapt2.path, targetApiLevel: config.emulator.avd.apiLevel });
    }
  });
  const provider = createProvider({ config, probe, uploads, logger });
  const manager = new EmulatorManager({ provider, sessions, maxConcurrent: config.emulator.maxConcurrent, logger, uploads });
  sessions.on('ended', ({ session }) => {
    uploads.remove(session.id).catch((err) => logger.error('Failed to delete session uploads:', err.message));
  });

  const app = createApp({ config, logger, tokens, sessions, manager, limiters, uploads });
  const server = http.createServer(app);
  // Large uploads on slow links need more than Node's 5-minute default; headers still must arrive quickly.
  server.requestTimeout = 30 * 60 * 1000;
  server.headersTimeout = 60 * 1000;
  const streamer = createFrameStreamer({ manager, logger, maxFps: config.stream.maxFps });
  const signaling = attachSignaling({ server, config, tokens, sessions, manager, logger, streamer });
  sessions.start();

  async function close() {
    sessions.stop();
    streamer.closeAll();
    await signaling.close();
    await manager.stopAll();
    await uploads.purgeAll().catch(() => {});
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (server.closeIdleConnections) server.closeIdleConnections();
    });
  }

  return { app, server, sessions, manager, probe, signaling, uploads, close };
}

async function main() {
  const config = loadConfig({ loadFiles: true });
  const logger = createLogger(config.logLevel);
  const app = buildServer(config, logger);
  await app.uploads.purgeAll();

  if (config.secretGenerated) {
    logger.warn('SESSION_SECRET is not set: using a random secret. Sessions will not survive a restart.');
  }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
  if (!loopback && !config.accessCode) {
    logger.warn(`Listening on ${config.host} without ACCESS_CODE: anyone who can reach this port can open a session.`);
  }

  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(config.port, config.host, resolve);
  });
  logger.info(`${config.name} v${config.version} (phase ${config.phase}) listening on http://${config.host}:${config.port}`);

  const env = await app.probe.get();
  if (env.ok) {
    logger.info('Android tooling detected: the emulator can be started. (Not yet verified on a real emulator: see yapilacaklar.md.)');
  } else {
    logger.warn('No usable Android emulator environment on this host. The UI will work; the game cannot run.');
    for (const c of env.checks.filter((x) => x.required && !x.ok)) logger.warn(`  - ${c.label}: ${c.detail}`);
  }

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    logger.info(`${signal} received, shutting down...`);
    setTimeout(() => process.exit(1), 10000).unref();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  main().catch((err) => {
    console.error('Fatal:', err.message);
    process.exit(1);
  });
}

module.exports = { buildServer };
