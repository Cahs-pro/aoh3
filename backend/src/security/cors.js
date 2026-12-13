'use strict';

/**
 * Is a browser Origin allowed to talk to this server?
 * - No Origin header (curl, native clients): allowed here; authentication still applies.
 * - Same host as the request: allowed (frontend served by this backend).
 * - Listed in ALLOWED_ORIGINS (or "*"): allowed.
 */
function isOriginAllowed(origin, requestHost, allowedOrigins) {
  if (!origin) return true;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (requestHost && parsed.host === requestHost) return true;
  return allowedOrigins.includes('*') || allowedOrigins.includes(parsed.origin);
}

/** CORS for the JSON API. Auth uses bearer tokens, never cookies, so credentials are not enabled. */
function cors({ allowedOrigins }) {
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (!origin) return next();

    const allowed = isOriginAllowed(origin, req.headers.host, allowedOrigins);
    if (allowed) {
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Vary', 'Origin');
      res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.set('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.set('Access-Control-Max-Age', '600');
      res.set('Access-Control-Expose-Headers', 'RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset, Retry-After');
    }
    if (req.method === 'OPTIONS') return res.status(allowed ? 204 : 403).end();
    return next();
  };
}

module.exports = { cors, isOriginAllowed };
