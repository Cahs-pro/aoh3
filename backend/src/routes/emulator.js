'use strict';

const { AppError, asyncHandler } = require('../errors');

const APK_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * GET  /api/emulator/status
 * POST /api/emulator/start   { apkId? }  -> 202 with status; progress arrives over the WebSocket
 * POST /api/emulator/stop                 -> 200 with status (idempotent)
 */
function register(router, { config, sessions, manager, limiters, requireSession }) {
  const withSession = (req, status) => ({
    ...status,
    session: sessions.view(req.session)
  });

  router.get(
    '/emulator/status',
    requireSession,
    asyncHandler(async (req, res) => {
      res.json(withSession(req, await manager.getStatus(req.session.id)));
    })
  );

  router.post(
    '/emulator/start',
    limiters.emulatorStart,
    requireSession,
    asyncHandler(async (req, res) => {
      const apkId = req.body && req.body.apkId;
      if (apkId !== undefined && (typeof apkId !== 'string' || !APK_ID.test(apkId))) {
        throw new AppError(400, 'INVALID_REQUEST', 'apkId must be an id returned by /api/upload.');
      }
      const status = await manager.start(req.session.id, { apkId: apkId || null });
      res.status(202).json(withSession(req, status));
    })
  );

  router.post(
    '/emulator/stop',
    requireSession,
    asyncHandler(async (req, res) => {
      res.json(withSession(req, await manager.stop(req.session.id)));
    })
  );
}

module.exports = { register };
