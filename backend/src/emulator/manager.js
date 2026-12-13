'use strict';

const { EventEmitter } = require('node:events');
const { AppError } = require('../errors');

const STATES = ['idle', 'starting', 'booting', 'installing', 'launching', 'running', 'stopping', 'error'];
const INACTIVE = new Set(['idle', 'error']);
const NO_FEATURES = { upload: false, streaming: false, input: false };

/**
 * Per-session emulator lifecycle and policy. It never talks to Android itself: it delegates to
 * an EmulatorProvider and enforces ownership (one emulator per session), global capacity,
 * idempotent stop and cleanup when a session ends.
 *
 * Emits 'state' ({ sessionId, status }) on every transition.
 */
class EmulatorManager extends EventEmitter {
  constructor({ provider, sessions, maxConcurrent, logger, uploads = null }) {
    super();
    this.provider = provider;
    this.uploads = uploads;
    this.maxConcurrent = maxConcurrent;
    this.logger = logger;
    this.entries = new Map(); // sessionId -> entry
    this.lastDescription = null;

    sessions.on('ended', ({ session, reason }) => {
      this.stop(session.id).catch((err) =>
        this.logger.error(`Failed to stop emulator for ended session (${reason}):`, err && err.message)
      );
    });
  }

  async describe() {
    this.lastDescription = await this.provider.describe();
    return this.lastDescription;
  }

  activeCount() {
    let n = 0;
    for (const e of this.entries.values()) if (!INACTIVE.has(e.state)) n += 1;
    return n;
  }

  /** Synchronous view used for WebSocket pushes. */
  snapshot(sessionId) {
    const e = this.entries.get(sessionId);
    const desc = this.lastDescription;
    return {
      state: e ? e.state : 'idle',
      error: e ? e.error : null,
      apk: e && e.apk ? e.apk : this._apkView(sessionId),
      startedAt: e ? e.startedAt : null,
      available: Boolean(desc && desc.canStart),
      reasons: desc ? desc.reasons : [],
      features: desc ? desc.features : NO_FEATURES
    };
  }

  async getStatus(sessionId) {
    await this.describe();
    return this.snapshot(sessionId);
  }

  async start(sessionId, { apkId = null } = {}) {
    const desc = await this.describe();
    if (!desc.canStart) {
      throw new AppError(
        503,
        'EMULATOR_UNAVAILABLE',
        'No Android emulator is available on this server, so the game cannot be started.',
        { reasons: desc.reasons }
      );
    }

    let apk = null;
    if (this.uploads) {
      apk = this.uploads.get(sessionId);
      if (!apk) throw new AppError(400, 'NO_APK', 'Upload your APK before starting the game.');
      if (apkId && apkId !== apk.id) throw new AppError(400, 'APK_MISMATCH', 'That APK is no longer the one uploaded for this session.');
    }

    const existing = this.entries.get(sessionId);
    if (existing && !INACTIVE.has(existing.state)) {
      throw new AppError(409, 'EMULATOR_BUSY', `The emulator for this session is already ${existing.state}.`);
    }
    if (this.activeCount() >= this.maxConcurrent) {
      throw new AppError(503, 'CAPACITY_REACHED', 'The server is running its maximum number of emulators. Try again later.');
    }

    const abort = new AbortController();
    const entry = { state: 'starting', error: null, apk: apk ? this.uploads.view(apk) : apkId ? { id: apkId } : null, startedAt: Date.now(), abort, task: null, stopping: null };
    this.entries.set(sessionId, entry);
    this._emit(sessionId, entry);

    entry.task = (async () => {
      try {
        await this.provider.start({
          sessionId,
          apk,
          apkId,
          signal: abort.signal,
          onState: (state) => {
            if (!abort.signal.aborted && STATES.includes(state)) this._set(sessionId, entry, state);
          }
        });
        if (!abort.signal.aborted) this._set(sessionId, entry, 'running');
      } catch (err) {
        if (abort.signal.aborted) return;
        this.logger.error(`Emulator start failed for session ${sessionId}:`, (err && err.stack) || err);
        entry.error = { code: (err && err.code) || 'START_FAILED', message: (err && err.publicMessage) || 'The emulator failed to start.' };
        this._set(sessionId, entry, 'error');
        try {
          await this.provider.stop(sessionId);
        } catch (stopErr) {
          this.logger.error('Cleanup after failed start also failed:', stopErr && stopErr.message);
        }
      }
    })();

    return this.snapshot(sessionId);
  }

  /** Idempotent: safe to call when nothing is running. */
  async stop(sessionId) {
    const entry = this.entries.get(sessionId);
    if (!entry) return this.snapshot(sessionId);
    if (entry.stopping) {
      await entry.stopping;
      return this.snapshot(sessionId);
    }

    entry.stopping = (async () => {
      this._set(sessionId, entry, 'stopping');
      entry.abort.abort();
      try {
        await entry.task;
      } catch {
        /* start task already handles its own errors */
      }
      try {
        await this.provider.stop(sessionId);
      } catch (err) {
        this.logger.error(`provider.stop failed for session ${sessionId}:`, err && err.message);
      }
      this.entries.delete(sessionId);
      this._emit(sessionId, { state: 'idle', error: null, apk: null, startedAt: null });
    })();

    await entry.stopping;
    return this.snapshot(sessionId);
  }

  async stopAll() {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }

  _apkView(sessionId) {
    if (!this.uploads) return null;
    return this.uploads.view(this.uploads.get(sessionId));
  }

  _requireRunning(sessionId) {
    const e = this.entries.get(sessionId);
    if (!e || e.state !== 'running') throw new AppError(409, 'NOT_RUNNING', 'The game is not running.');
  }

  async captureFrame(sessionId) {
    this._requireRunning(sessionId);
    return this.provider.captureFrame(sessionId);
  }

  async sendInput(sessionId, event) {
    this._requireRunning(sessionId);
    return this.provider.sendInput(sessionId, event);
  }

  _set(sessionId, entry, state) {
    entry.state = state;
    this._emit(sessionId, entry);
  }

  _emit(sessionId, entry) {
    const desc = this.lastDescription;
    this.emit('state', {
      sessionId,
      status: {
        state: entry.state,
        error: entry.error,
        apk: entry.apk,
        startedAt: entry.startedAt,
        available: Boolean(desc && desc.canStart),
        reasons: desc ? desc.reasons : [],
        features: desc ? desc.features : NO_FEATURES
      }
    });
  }
}

module.exports = { EmulatorManager, STATES };
