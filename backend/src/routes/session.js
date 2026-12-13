'use strict';

const { AppError, asyncHandler } = require('../errors');
const { safeEqual } = require('../security/tokens');

/**
 * POST   /api/session  - start a session, returns a bearer token (needs accessCode if ACCESS_CODE is set)
 * GET    /api/session  - validate the current token
 * DELETE /api/session  - end the session (also stops its emulator and removes its files)
 */
function register(router, { config, sessions, tokens, limiters, requireSession }) {
  router.post(
    '/session',
    limiters.sessionCreate,
    asyncHandler(async (req, res) => {
      if (config.accessCode) {
        const given = req.body && typeof req.body.accessCode === 'string' ? req.body.accessCode : '';
        if (!given) throw new AppError(401, 'ACCESS_CODE_REQUIRED', 'An access code is required.');
        if (!safeEqual(given, config.accessCode)) throw new AppError(401, 'ACCESS_CODE_INVALID', 'Incorrect access code.');
      }
      const session = sessions.create({ ip: req.ip });
      const { token } = tokens.issue({ sid: session.id, ttlMs: config.session.maxMs });
      res.status(201).json({ token, session: sessions.view(session) });
    })
  );

  router.get('/session', requireSession, (req, res) => {
    res.json({ session: sessions.view(req.session) });
  });

  router.delete('/session', requireSession, (req, res) => {
    sessions.destroy(req.session.id, 'logout');
    res.status(204).end();
  });
}

module.exports = { register };
