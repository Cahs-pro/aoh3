'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { AppError } = require('../errors');

/**
 * In-memory session registry with an idle timeout and an absolute lifetime.
 * Emits 'ended' ({ session, reason }) whenever a session is destroyed or expires, so other
 * components (emulator manager, WebSocket layer, upload cleanup) can release their resources.
 */
class SessionStore extends EventEmitter {
  constructor({ idleMs, maxMs, maxSessions, maxPerIp, now = Date.now }) {
    super();
    this.idleMs = idleMs;
    this.maxMs = maxMs;
    this.maxSessions = maxSessions;
    this.maxPerIp = maxPerIp;
    this.now = now;
    this.sessions = new Map();
    this.timer = null;
  }

  get size() {
    return this.sessions.size;
  }

  create({ ip } = {}) {
    this.sweep();
    if (this.sessions.size >= this.maxSessions) {
      throw new AppError(503, 'SERVER_BUSY', 'All session slots are in use. Please try again later.');
    }
    if (ip && this._countForIp(ip) >= this.maxPerIp) {
      throw new AppError(429, 'TOO_MANY_SESSIONS', 'Too many active sessions from your network. End one and retry.');
    }
    const t = this.now();
    const session = { id: crypto.randomUUID(), ip: ip || null, createdAt: t, lastSeenAt: t };
    this.sessions.set(session.id, session);
    return session;
  }

  /** Returns the live session or null. Expired sessions are destroyed on access. */
  get(id) {
    const session = this.sessions.get(id);
    if (!session) return null;
    const reason = this._expiredReason(session);
    if (reason) {
      this.destroy(id, reason);
      return null;
    }
    return session;
  }

  touch(id) {
    const session = this.get(id);
    if (session) session.lastSeenAt = this.now();
    return session;
  }

  destroy(id, reason = 'ended') {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    this.emit('ended', { session, reason });
    return true;
  }

  sweep() {
    for (const id of [...this.sessions.keys()]) this.get(id);
  }

  start(intervalMs = 30000) {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  view(session) {
    const hardExpiresAt = session.createdAt + this.maxMs;
    const idleExpiresAt = session.lastSeenAt + this.idleMs;
    return {
      id: session.id,
      createdAt: session.createdAt,
      idleExpiresAt,
      hardExpiresAt,
      expiresAt: Math.min(hardExpiresAt, idleExpiresAt)
    };
  }

  _expiredReason(session) {
    const t = this.now();
    if (t >= session.createdAt + this.maxMs) return 'max-lifetime';
    if (t >= session.lastSeenAt + this.idleMs) return 'idle-timeout';
    return null;
  }

  _countForIp(ip) {
    let n = 0;
    for (const s of this.sessions.values()) if (s.ip === ip) n += 1;
    return n;
  }
}

module.exports = { SessionStore };
