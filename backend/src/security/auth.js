'use strict';

const { AppError } = require('../errors');

/**
 * Resolve a bearer token to a live session, or null.
 * Shared by the HTTP middleware and the WebSocket "auth" message.
 */
function authenticateToken(token, { tokens, sessions }) {
  const claims = tokens.verify(token);
  if (!claims) return null;
  return sessions.get(claims.sid); // null if expired, logged out or unknown
}

function createRequireSession(deps) {
  return function requireSession(req, res, next) {
    const header = req.headers.authorization || '';
    const match = /^Bearer ([A-Za-z0-9_.-]+)$/.exec(header);
    if (!match) {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Missing or malformed Authorization header.'));
    }
    const session = authenticateToken(match[1], deps);
    if (!session) {
      return next(new AppError(401, 'SESSION_INVALID', 'Your session is invalid or has expired. Start a new session.'));
    }
    deps.sessions.touch(session.id);
    req.session = session;
    return next();
  };
}

module.exports = { authenticateToken, createRequireSession };
