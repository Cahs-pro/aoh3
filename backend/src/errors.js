'use strict';

/** An error whose status, code and message are safe to show to API clients. */
class AppError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Express 4 does not catch rejected promises; this forwards them to the error handler. */
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve().then(() => fn(req, res, next)).catch(next);
};

function errorHandler(logger) {
  // eslint-disable-next-line no-unused-vars
  return (err, req, res, next) => {
    if (res.headersSent) return next(err);

    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Internal server error.';
    let details;

    if (err instanceof AppError) {
      ({ status, code, message, details } = err);
    } else if (err && err.type === 'entity.too.large') {
      status = 413;
      code = 'PAYLOAD_TOO_LARGE';
      message = 'Request body is too large.';
    } else if (err && err.type === 'entity.parse.failed') {
      status = 400;
      code = 'INVALID_JSON';
      message = 'Request body is not valid JSON.';
    } else {
      logger.error('Unhandled error:', (err && err.stack) || err);
    }

    const body = { error: { code, message } };
    if (details !== undefined) body.error.details = details;
    return res.status(status).json(body);
  };
}

module.exports = { AppError, asyncHandler, errorHandler };
