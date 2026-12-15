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

const TASKS = ['all', 'feed', 'chats', 'lifecycle'];

/**
 * POST /jobs/run[?task=all|feed|chats|lifecycle]
 * Protected by x-jobs-key matching JOBS_SECRET or HEALTH_KEY.
 *
 * With no `task` it runs everything (same as before), so an existing single
 * cron job keeps working. For scale, create separate scheduler jobs:
 *   ?task=feed       every 5 min  (6h feed return)
 *   ?task=chats      every 5 min  (7-day chat expiry)
 *   ?task=lifecycle  daily        (day 15/20/25 reminders + day 30 expiry)
 */
router.post(
  '/run',
  asyncHandler(async (req, res) => {
    const key = process.env.JOBS_SECRET || process.env.HEALTH_KEY;
    if (!key || !safeEqual(req.headers['x-jobs-key'], key)) {
      return res.status(404).json({ message: 'Not found', code: 'NOT_FOUND' });
    }
    const task = String(req.query.task || req.body?.task || 'all').toLowerCase();
    if (!TASKS.includes(task)) {
      return res.status(400).json({ message: `task must be one of: ${TASKS.join(', ')}`, code: 'BAD_TASK' });
    }
    const summary = await jobs.runAll(task);
    res.json({ ok: true, task, summary });
  })
);

module.exports = router;
