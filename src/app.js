/**
 * Express app — the Vercel entry point.
 *
 * Vercel's Express runtime imports this file and needs the DEFAULT EXPORT to be the
 * Express app itself (a function), not an object — that was the cause of the earlier
 * "Invalid export found in module /var/task/src/app.js" 500. `app.createApp` is also
 * attached so any code that still does `const { createApp } = require('./app')` works.
 */
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const config = require('./config');
const { errorMiddleware } = require('./utils/errors');
const { registerListeners } = require('./events/listeners');

const healthRoutes = require('./modules/health/routes');
const authRoutes = require('./modules/auth/routes');
const listingsRoutes = require('./modules/listings/routes');
const connectionsRoutes = require('./modules/connections/routes');
const paymentsRoutes = require('./modules/payments/routes');
const devicesRoutes = require('./modules/devices/routes');
const usersRoutes = require('./modules/users/routes');
const adminRoutes = require('./modules/admin/routes');
const verificationRoutes = require('./modules/verification/routes');
const realtimeRoutes = require('./modules/realtime/routes');
const uploadsRoutes = require('./modules/uploads/routes');
const chatRoutes = require('./modules/chat/routes');
const jobsRoutes = require('./modules/jobs/routes');
const popupsRoutes = require('./modules/popups/routes');

// Public share + Android App Links (no auth). Mounted early, before 404.
const shareRoutes = require('../share-routes');

function createApp() {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
  app.use(
    cors({
      origin: true,
      credentials: true,
    })
  );

  // Vercel rejects bodies > 4.5 MB before they reach this code, so keep our own limit just
  // under it: oversized requests get a clear JSON 413 instead of an opaque platform error.
  app.use(express.json({ limit: '4mb' }));
  app.use(morgan(config.env === 'production' ? 'combined' : 'dev'));

  // NOTE: rate-limit counters live in memory, i.e. per serverless instance. This stops
  // casual abuse; it is not a hard global limit.
  app.use(
    '/auth',
    rateLimit({ windowMs: 60_000, max: 40, standardHeaders: true, legacyHeaders: false })
  );
  app.use(
    '/uploads',
    rateLimit({ windowMs: 60_000, max: 60, standardHeaders: true, legacyHeaders: false })
  );

  // Root + liveness (root route added so opening the bare URL returns 200 OK).
  app.get('/', (_req, res) => {
    res.json({ ok: true, service: 'estatepal-api', status: 'running', version: 'v7-popups' });
  });
  app.use('/health', healthRoutes);

  app.use('/auth', authRoutes);
  app.use('/me', usersRoutes);
  app.use('/listings', listingsRoutes);
  app.use('/connections', connectionsRoutes);
  app.use('/payments', paymentsRoutes);
  app.use('/devices', devicesRoutes);
  app.use('/admin', adminRoutes);
  app.use('/verification', verificationRoutes);
  app.use('/realtime', realtimeRoutes);
  app.use('/uploads', uploadsRoutes);
  app.use('/chat', chatRoutes);
  app.use('/jobs', jobsRoutes);
  app.use('/popups', popupsRoutes);

  // Public link previews + assetlinks.json (must be before the 404 handler)
  app.use(shareRoutes());

  app.use((_req, res) => {
    res.status(404).json({ message: 'Not found', code: 'NOT_FOUND' });
  });
  app.use(errorMiddleware);
  return app;
}

const app = createApp();

// Register domain-event listeners exactly once per process (idempotent).
// Done here — not in server.js — so it also runs when Vercel loads this file directly.
registerListeners();

process.on('unhandledRejection', (err) => {
  console.error('[unhandledRejection]', err);
});

app.createApp = createApp;
module.exports = app;
