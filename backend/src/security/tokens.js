'use strict';

const crypto = require('node:crypto');

const b64u = (input) => Buffer.from(input).toString('base64url');

/**
 * Stateless, HMAC-SHA256 signed bearer tokens: base64url(payload).base64url(signature).
 * A valid token is necessary but not sufficient: the session must also still exist in the
 * SessionStore, which is what makes logout, expiry and emulator shutdown revoke access.
 */
function createTokens(secret, { now = Date.now } = {}) {
  const mac = (data) => crypto.createHmac('sha256', secret).update(data).digest();

  return {
    issue({ sid, ttlMs }) {
      const iat = now();
      const exp = iat + ttlMs;
      const payload = b64u(JSON.stringify({ sid, iat, exp }));
      return { token: `${payload}.${b64u(mac(payload))}`, expiresAt: exp };
    },

    /** @returns {{sid:string, iat:number, exp:number} | null} */
    verify(token) {
      if (typeof token !== 'string' || token.length > 512) return null;
      const parts = token.split('.');
      if (parts.length !== 2) return null;
      const [payload, signature] = parts;

      const expected = mac(payload);
      const given = Buffer.from(signature, 'base64url');
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;

      let data;
      try {
        data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      } catch {
        return null;
      }
      if (!data || typeof data.sid !== 'string' || typeof data.exp !== 'number') return null;
      if (data.exp <= now()) return null;
      return data;
    }
  };
}

/** Constant-time string comparison that does not leak length. */
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

module.exports = { createTokens, safeEqual };
