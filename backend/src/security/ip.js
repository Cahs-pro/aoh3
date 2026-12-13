'use strict';

/**
 * Client IP for plain Node requests (used by the WebSocket upgrade handler).
 * Mirrors Express's `trust proxy = <hops>` behaviour: with N trusted hops the client
 * is the Nth address from the right of X-Forwarded-For. With 0 hops, headers are ignored.
 */
function clientIp(req, trustedHops = 0) {
  if (trustedHops > 0) {
    const xff = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (xff.length > 0) return xff[Math.max(0, xff.length - trustedHops)];
  }
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = { clientIp };
