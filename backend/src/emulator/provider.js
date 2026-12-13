'use strict';

/**
 * EmulatorProvider contract. A provider owns the real Android runtime; EmulatorManager owns policy
 * (ownership, limits, state, events).
 *
 *   describe()                  -> { name, canStart, reasons, checks, features:{upload,streaming,input} }
 *   start({sessionId, apk, signal, onState}) -> resolves once the game is running; reports
 *                                  'booting' | 'installing' | 'launching' via onState; rejects on abort
 *   stop(sessionId)             -> idempotent; kills the emulator and frees resources
 *   captureFrame(sessionId)     -> { png: Buffer, width, height }
 *   sendInput(sessionId, event) -> forwards a browser input event to Android
 */
class EmulatorProvider {
  async describe() { throw new Error('describe() not implemented'); }
  async start() { throw new Error('start() not implemented'); }
  async stop() { throw new Error('stop() not implemented'); }
  async captureFrame() { throw new Error('captureFrame() not implemented'); }
  async sendInput() { throw new Error('sendInput() not implemented'); }
}

function createProvider({ config, probe, uploads, logger }) {
  const { AdbEmulatorProvider } = require('./adbProvider');
  return new AdbEmulatorProvider({ config, probe, uploads, logger });
}

module.exports = { EmulatorProvider, createProvider };
