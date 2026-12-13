'use strict';

const { WebSocketServer } = require('ws');
const { isOriginAllowed } = require('../security/cors');
const { authenticateToken } = require('../security/auth');
const { clientIp } = require('../security/ip');

/**
 * WebSocket endpoint: /ws
 *
 * Protocol (JSON text frames, max 64 KiB):
 *   server -> {type:'hello', phase, authTimeoutMs}
 *   client -> {type:'auth', token}                       must be the first message, within authTimeoutMs
 *   server -> {type:'ready', sessionId, status}
 *   client -> {type:'ping', t}      server -> {type:'pong', t}
 *   client -> {type:'status'}       server -> {type:'status', status}
 *   server -> {type:'status', status}                    pushed on every emulator state change
 *   server -> {type:'session-ended', reason}             then the socket is closed
 *   server -> {type:'error', code, message}
 *   client -> {type:'stream-start'} | {type:'stream-stop'}   screen frames then arrive as BINARY messages:
 *             byte 0 = 1 (PNG), bytes 1.. = PNG image; plus JSON {type:'frame-info', width, height}
 *   client -> {type:'input', kind:'pointer'|'key'|'nav', ...}   forwarded to Android (see emulator/input.js)
 *   webrtc-offer / webrtc-answer / webrtc-ice are reserved and answered with NOT_IMPLEMENTED
 *     (frames are streamed over this WebSocket instead of WebRTC).
 *
 * Close codes: 4400 bad frame, 4401 unauthenticated, 4403 session ended,
 *              4409 too many sockets for this session, 4429 message flood.
 */
function attachSignaling({ server, config, tokens, sessions, manager, logger, streamer }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.ws.maxPayload });
  const bySession = new Map(); // sessionId -> Set<WebSocket>
  const perIp = new Map(); // ip -> open socket count

  const send = (ws, message) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
  };
  const sendError = (ws, code, message, extra) => send(ws, { type: 'error', code, message, ...extra });

  function refuse(socket, status, text) {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  }

  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {
      return refuse(socket, 400, 'Bad Request');
    }
    if (pathname !== '/ws') return refuse(socket, 404, 'Not Found');
    if (!isOriginAllowed(req.headers.origin, req.headers.host, config.allowedOrigins)) {
      return refuse(socket, 403, 'Forbidden');
    }
    const ip = clientIp(req, config.trustProxy);
    if (wss.clients.size >= config.ws.maxConnections || (perIp.get(ip) || 0) >= config.ws.maxPerIp) {
      return refuse(socket, 503, 'Service Unavailable');
    }
    return wss.handleUpgrade(req, socket, head, (ws) => {
      ws.clientIp = ip;
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    perIp.set(ws.clientIp, (perIp.get(ws.clientIp) || 0) + 1);
    ws.isAlive = true;
    ws.sessionId = null;
    ws.inputWarned = false;
    let windowStart = Date.now();
    let count = 0;

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const authTimer = setTimeout(() => {
      if (!ws.sessionId) ws.close(4401, 'Authentication timeout');
    }, config.ws.authTimeoutMs);

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (ws.sessionId && streamer) streamer.unsubscribe(ws.sessionId, ws);
      const n = (perIp.get(ws.clientIp) || 1) - 1;
      if (n <= 0) perIp.delete(ws.clientIp);
      else perIp.set(ws.clientIp, n);
      if (ws.sessionId) {
        const set = bySession.get(ws.sessionId);
        if (set) {
          set.delete(ws);
          if (set.size === 0) bySession.delete(ws.sessionId);
        }
      }
    });

    ws.on('error', (err) => logger.debug('WebSocket error:', err && err.message));

    ws.on('message', (data, isBinary) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        count = 0;
      }
      if (++count > config.ws.messagesPerSecond) return ws.close(4429, 'Too many messages');
      if (isBinary) return ws.close(4400, 'Binary frames are not supported');

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return ws.close(4400, 'Invalid JSON');
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return ws.close(4400, 'Invalid message');

      if (!ws.sessionId) {
        if (msg.type !== 'auth') return ws.close(4401, 'Authenticate first');
        return handleAuth(ws, msg, authTimer);
      }
      return handleMessage(ws, msg).catch((err) => {
        logger.error('WebSocket handler failed:', (err && err.stack) || err);
        sendError(ws, 'INTERNAL_ERROR', 'Internal server error.');
      });
    });

    send(ws, { type: 'hello', phase: config.phase, authTimeoutMs: config.ws.authTimeoutMs });
  });

  function handleAuth(ws, msg, authTimer) {
    const session = authenticateToken(msg.token, { tokens, sessions });
    if (!session) return ws.close(4401, 'Invalid or expired token');

    const set = bySession.get(session.id) || new Set();
    if (set.size >= config.ws.maxPerSession) return ws.close(4409, 'Too many connections for this session');

    clearTimeout(authTimer);
    ws.sessionId = session.id;
    set.add(ws);
    bySession.set(session.id, set);
    sessions.touch(session.id);
    return manager
      .getStatus(session.id)
      .then((status) => send(ws, { type: 'ready', sessionId: session.id, status }))
      .catch((err) => {
        logger.error('Failed to build status for ready message:', err && err.message);
        sendError(ws, 'INTERNAL_ERROR', 'Internal server error.');
      });
  }

  async function handleMessage(ws, msg) {
    if (msg.type === 'ping') {
      return send(ws, { type: 'pong', t: typeof msg.t === 'number' ? msg.t : null });
    }
    if (!sessions.touch(ws.sessionId)) return ws.close(4403, 'Session ended');

    switch (msg.type) {
      case 'status':
        return send(ws, { type: 'status', status: await manager.getStatus(ws.sessionId) });
      case 'webrtc-offer':
      case 'webrtc-answer':
      case 'webrtc-ice':
        return sendError(ws, 'NOT_IMPLEMENTED', 'WebRTC is not implemented; use stream-start to receive frames over this WebSocket.');
      case 'stream-start':
        if (manager.snapshot(ws.sessionId).state !== 'running') return sendError(ws, 'NOT_RUNNING', 'The game is not running.');
        streamer.subscribe(ws.sessionId, ws);
        return undefined;
      case 'stream-stop':
        streamer.unsubscribe(ws.sessionId, ws);
        return undefined;
      case 'input':
        try {
          await manager.sendInput(ws.sessionId, msg);
        } catch (err) {
          if (!ws.inputWarned) {
            ws.inputWarned = true;
            sendError(ws, (err && err.code) || 'INPUT_FAILED', 'Input could not be delivered to the game.');
          }
        }
        return undefined;
      default:
        return sendError(ws, 'UNSUPPORTED_MESSAGE', `Unknown message type "${msg.type.slice(0, 32)}".`);
    }
  }

  const onState = ({ sessionId, status }) => {
    for (const ws of bySession.get(sessionId) || []) send(ws, { type: 'status', status });
  };
  const onEnded = ({ session, reason }) => {
    for (const ws of [...(bySession.get(session.id) || [])]) {
      send(ws, { type: 'session-ended', reason });
      ws.close(4403, 'Session ended');
    }
  };
  manager.on('state', onState);
  sessions.on('ended', onEnded);

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
      } else {
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, config.ws.heartbeatMs);
  heartbeat.unref();

  return {
    wss,
    close() {
      clearInterval(heartbeat);
      manager.off('state', onState);
      sessions.off('ended', onEnded);
      for (const ws of wss.clients) ws.terminate();
      return new Promise((resolve) => wss.close(() => resolve()));
    }
  };
}

module.exports = { attachSignaling };
