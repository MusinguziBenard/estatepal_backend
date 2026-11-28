/**
 * Local / long-running-host entry point.
 *
 *   npm run dev   → listens on PORT (default 4000)
 *
 * On Vercel (process.env.VERCEL is set) nothing listens: Vercel invokes the exported
 * Express app per request, so this file only exports it. There is no Socket.IO server —
 * realtime goes through Supabase Realtime Broadcast (see src/services/realtime.js), which
 * behaves identically locally and on Vercel.
 */
const config = require('./config');
const app = require('./app');

if (!process.env.VERCEL) {
  app.listen(config.port, () => {
    console.log(`EstatePal API listening on :${config.port} (${config.env})`);
    console.log(`Health:    http://localhost:${config.port}/health`);
    console.log('Realtime:  Supabase Broadcast (GET /realtime/config)');
  });
}

module.exports = app;
