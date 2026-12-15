const { Router } = require('express');
const { asyncHandler } = require('../../utils/errors');
const { requireAuth } = require('../../middleware/auth');
const config = require('../../config');
const { channelsFor } = require('../../services/realtime');

const router = Router();

/**
 * GET /realtime/config   (auth required)
 * Everything the app needs to subscribe to live updates via Supabase Realtime Broadcast.
 * The anon/publishable key is public by design — it is NOT the service-role key.
 */
router.get(
  '/config',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!config.supabase.url || !config.supabase.anonKey) {
      return res.status(503).json({
        message: 'Realtime is not configured on the server (set SUPABASE_ANON_KEY).',
        code: 'REALTIME_NOT_CONFIGURED',
      });
    }
    res.set('Cache-Control', 'private, max-age=300');
    res.json({
      url: config.supabase.url,
      anonKey: config.supabase.anonKey,
      channels: channelsFor(req.user),
      // channel name for a single listing's live updates: "lst_<listingId>"
      listingChannelPrefix: 'lst_',
      events: {
        public: [
          'listing:published',
          'listing:updated',
          'listing:created',
          'listing:under_review',
          'listing:unavailable',
        ],
        user: [
          'identity:status',
          'listing:status',
          'listing:updated',
          'connection:new',
          'connection:updated',
          'connection:unlocked',
          'payment:verified',
          'payment:rejected',
          'chat:message',
          'chat:updated',
        ],
        admin: ['identity:pending', 'listing:created', 'payment:proof'],
      },
    });
  })
);

module.exports = router;
