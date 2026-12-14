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


/** GET /health/app-config — public non-sensitive config for the mobile app */
router.get('/app-config', (_req, res) => {
  const config = require('../../config');
  res.json({
    support: config.support,
    ownerEditWindowHours: config.ownerEditWindowHours || 2,
    listingExpiryDays: config.listingExpiryDays || 30,
    connectionChatWindowDays: 7,
    connectionFeedLockHours: 6,
    // Primary categories stay Land & Sugarcane; OTHER is secondary for custom assets
    categories: [
      { id: 'LAND', label: 'Land', primary: true },
      { id: 'SUGARCANE_PLANTATION', label: 'Sugarcane', primary: true },
      { id: 'OTHER', label: 'Other', primary: false },
    ],
    // Soft labels (no payment language for store review)
    labels: {
      verifyWithAdmin: 'Verify with admin',
      adminVerify: 'Admin verify',
      contactUnlocked: 'Contact unlocked — chat inside the app',
    },
    // Buyer disclaimer for physical products / assets (non-disruptive, always-on copy)
    disclaimer: {
      title: 'Buyer responsibility',
      body:
        'Always verify the authenticity, ownership, and condition of any property or item before paying. Meet in safe public places, involve trusted witnesses where possible, and cooperate with local authorities if anything appears fraudulent. EstatePal connects buyers and sellers; it does not guarantee titles, quality, or outcomes of off-platform deals.',
      short:
        'Verify authenticity and ownership before any payment. Cooperate with local authorities if needed.',
    },
  });
});

module.exports = router;
