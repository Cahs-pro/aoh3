'use strict';

const express = require('express');
const { AppError, errorHandler } = require('./errors');
const { cors } = require('./security/cors');
const { securityHeaders, noStore } = require('./security/headers');
const { createRequireSession } = require('./security/auth');
const healthRoutes = require('./routes/health');
const sessionRoutes = require('./routes/session');
const emulatorRoutes = require('./routes/emulator');
const uploadRoutes = require('./routes/upload');

/** Build the Express application. All collaborators are injected so they can be replaced in tests. */
function createApp({ config, logger, tokens, sessions, manager, limiters, uploads }) {
  const app = express();
  app.disable('x-powered-by');
  if (config.trustProxy > 0) app.set('trust proxy', config.trustProxy);

  app.use(securityHeaders(config));

  const requireSession = createRequireSession({ tokens, sessions });
  const deps = { config, logger, tokens, sessions, manager, limiters, requireSession, uploads };

  const api = express.Router();
  api.use(noStore);
  api.use(cors(config));
  api.use(limiters.global);
  api.use(express.json({ limit: '10kb' }));
  healthRoutes.register(api, deps);
  sessionRoutes.register(api, deps);
  emulatorRoutes.register(api, deps);
  uploadRoutes.register(api, deps);
  api.use((req, res, next) => next(new AppError(404, 'NOT_FOUND', 'Unknown API endpoint.')));
  app.use('/api', api);

  if (config.serveFrontend) {
    app.use(
      express.static(config.frontendDir, {
        dotfiles: 'ignore',
        index: 'index.html',
        maxAge: config.production ? '1h' : 0
      })
    );
  }

  app.use(errorHandler(logger));
  return app;
}

module.exports = { createApp };
