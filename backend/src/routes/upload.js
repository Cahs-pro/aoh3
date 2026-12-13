'use strict';

const { AppError, asyncHandler } = require('../errors');

/**
 * POST /api/upload?name=<file name>
 *
 * The request body IS the APK (Content-Type: application/vnd.android.package-archive). A raw body
 * (instead of multipart) is streamed straight to disk with a byte cap and gives the browser real
 * upload progress with a plain XMLHttpRequest. Response: 201 { apk: {...metadata, warnings} }.
 *
 * The APK is validated (ZIP structure, manifest, aapt2 package detection) and is NEVER executed here;
 * it is only ever handed to `adb install` inside the emulator.
 */
function register(router, { config, manager, uploads, limiters, requireSession }) {
  router.post(
    '/upload',
    limiters.upload,
    requireSession,
    asyncHandler(async (req, res) => {
      const desc = await manager.describe();
      if (!desc.features.upload) {
        throw new AppError(503, 'UPLOAD_UNAVAILABLE', 'APK upload is not available because this server has no Android tools.', { reasons: desc.reasons });
      }
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > config.upload.maxBytes) {
        throw new AppError(413, 'FILE_TOO_LARGE', `APK uploads are limited to ${Math.floor(config.upload.maxBytes / (1024 * 1024))} MB.`);
      }
      const state = manager.snapshot(req.session.id).state;
      if (state !== 'idle' && state !== 'error') {
        throw new AppError(409, 'EMULATOR_BUSY', 'Stop the game before uploading a different APK.');
      }
      let name = null;
      try {
        name = new URL(req.url || '/', 'http://localhost').searchParams.get('name');
      } catch {
        /* default name */
      }
      const apk = await uploads.save(req.session.id, req, { name });
      res.status(201).json({ apk });
    })
  );
}

module.exports = { register };
