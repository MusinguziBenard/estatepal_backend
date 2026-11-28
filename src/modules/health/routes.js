const crypto = require('crypto');
const { Router } = require('express');
const { asyncHandler } = require('../../utils/errors');
const { runChecks } = require('../../services/diagnostics');

const router = Router();

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** GET /health — cheap liveness probe (no external calls). */
router.get('/', (_req, res) => {
  res.json({ ok: true, service: 'estatepal-api', time: new Date().toISOString() });
});

/**
 * GET /health/deep — checks Supabase, Realtime, Cloudinary and email config.
 * Protected: send header  x-health-key: <HEALTH_KEY env var>. 404s if HEALTH_KEY is unset.
 */
router.get(
  '/deep',
  asyncHandler(async (req, res) => {
    const key = process.env.HEALTH_KEY;
    if (!key || !safeEqual(req.headers['x-health-key'], key)) {
      return res.status(404).json({ message: 'Not found', code: 'NOT_FOUND' });
    }
    const result = await runChecks();
    res.status(result.ok ? 200 : 503).json(result);
  })
);

module.exports = router;
