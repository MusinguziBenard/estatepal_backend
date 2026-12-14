const crypto = require('crypto');
const { Router } = require('express');
const { asyncHandler } = require('../../utils/errors');
const jobs = require('./service');

const router = Router();

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/**
 * POST /jobs/run
 * Protected by x-jobs-key matching JOBS_SECRET or HEALTH_KEY.
 * Wire Vercel Cron: every hour → this endpoint.
 */
router.post(
  '/run',
  asyncHandler(async (req, res) => {
    const key = process.env.JOBS_SECRET || process.env.HEALTH_KEY;
    if (!key || !safeEqual(req.headers['x-jobs-key'], key)) {
      return res.status(404).json({ message: 'Not found', code: 'NOT_FOUND' });
    }
    const summary = await jobs.runAll();
    res.json({ ok: true, summary });
  })
);

module.exports = router;
