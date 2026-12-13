'use strict';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function createLogger(level = 'info', sink = console) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const emit = (name, fn) => (...args) => {
    if (LEVELS[name] >= threshold) fn.call(sink, `[${new Date().toISOString()}] ${name.toUpperCase()}`, ...args);
  };
  return {
    debug: emit('debug', sink.log),
    info: emit('info', sink.log),
    warn: emit('warn', sink.warn),
    error: emit('error', sink.error)
  };
}

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

module.exports = { createLogger, silentLogger };
