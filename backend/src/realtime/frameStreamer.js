'use strict';

const crypto = require('node:crypto');

const FRAME_PNG = 1; // first byte of every binary frame; the rest is a PNG
const MAX_BUFFERED = 2 * 1024 * 1024;
const MAX_CONSECUTIVE_ERRORS = 5;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Captures the emulator screen and pushes it to subscribed WebSocket viewers.
 * One capture loop per session, only while at least one viewer is subscribed. Unchanged frames are
 * not re-sent, slow viewers are skipped (backpressure), and pacing is capped at maxFps.
 *
 * This is a deliberately simple transport (PNG over WebSocket): it works in every browser with no
 * native dependencies, at the cost of latency/bandwidth versus WebRTC H.264 (see docs).
 */
function createFrameStreamer({ manager, logger, maxFps }) {
  const streams = new Map(); // sessionId -> { viewers:Set, running, hash, size }
  const interval = 1000 / maxFps;

  const send = (ws, data, opts) => {
    if (ws.readyState === ws.OPEN) ws.send(data, opts);
  };

  async function loop(sessionId, stream) {
    let errors = 0;
    while (stream.running && stream.viewers.size > 0) {
      const t0 = Date.now();
      try {
        if (manager.snapshot(sessionId).state !== 'running') break;
        const frame = await manager.captureFrame(sessionId);
        errors = 0;

        const sizeChanged = !stream.size || stream.size.width !== frame.width || stream.size.height !== frame.height;
        stream.size = { width: frame.width, height: frame.height };
        const hash = crypto.createHash('md5').update(frame.png).digest('hex');
        const changed = hash !== stream.hash;
        stream.hash = hash;

        const payload = Buffer.concat([Buffer.from([FRAME_PNG]), frame.png]);
        for (const ws of stream.viewers) {
          if (sizeChanged || ws.needsFrameInfo) {
            send(ws, JSON.stringify({ type: 'frame-info', width: frame.width, height: frame.height }));
            ws.needsFrameInfo = false;
          }
          if ((changed || ws.needsFrame) && ws.bufferedAmount < MAX_BUFFERED) {
            send(ws, payload, { binary: true });
            ws.needsFrame = false;
          }
        }
      } catch (err) {
        errors += 1;
        logger.warn(`Frame capture failed for session ${sessionId}: ${err && err.message}`);
        if (errors >= MAX_CONSECUTIVE_ERRORS) {
          for (const ws of stream.viewers) send(ws, JSON.stringify({ type: 'error', code: 'STREAM_FAILED', message: 'The screen stream stopped after repeated capture errors.' }));
          break;
        }
        await sleep(1000);
      }
      await sleep(Math.max(0, interval - (Date.now() - t0)));
    }
    stream.running = false;
    if (streams.get(sessionId) === stream && stream.viewers.size === 0) streams.delete(sessionId);
  }

  return {
    subscribe(sessionId, ws) {
      let stream = streams.get(sessionId);
      if (!stream) {
        stream = { viewers: new Set(), running: false, hash: null, size: null };
        streams.set(sessionId, stream);
      }
      ws.needsFrame = true;
      ws.needsFrameInfo = true;
      stream.viewers.add(ws);
      if (!stream.running) {
        stream.running = true;
        loop(sessionId, stream);
      }
    },
    unsubscribe(sessionId, ws) {
      const stream = streams.get(sessionId);
      if (!stream) return;
      stream.viewers.delete(ws);
      if (stream.viewers.size === 0) {
        stream.running = false;
        streams.delete(sessionId);
      }
    },
    closeAll() {
      for (const s of streams.values()) s.running = false;
      streams.clear();
    }
  };
}

module.exports = { createFrameStreamer, FRAME_PNG };
