'use strict';

const { asyncHandler } = require('../errors');

/** GET /api/health - public. Never includes filesystem paths or session data. */
function register(router, { config, manager }) {
  router.get(
    '/health',
    asyncHandler(async (req, res) => {
      const desc = await manager.describe();
      res.json({
        ok: true,
        name: config.name,
        version: config.version,
        phase: config.phase,
        uptimeSec: Math.round(process.uptime()),
        time: Date.now(),
        auth: { accessCodeRequired: Boolean(config.accessCode) },
        features: desc.features,
        limits: { maxUploadBytes: config.upload.maxBytes },
        emulator: {
          provider: desc.name,
          available: desc.canStart,
          reasons: desc.reasons,
          checks: desc.checks
        }
      });
    })
  );
}

module.exports = { register };
