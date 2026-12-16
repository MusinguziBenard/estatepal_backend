/**
 * Public + lightweight pop-up routes.
 * Admin CRUD lives under /admin/popups (see admin/routes.js).
 */
const { Router } = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../../utils/errors');
const { validate } = require('../../middleware/validate');
const { optionalAuth, requireAuth } = require('../../middleware/auth');
const popups = require('./service');

const router = Router();

/**
 * GET /popups/active
 * Query: installedVersion (optional semver string from the mobile app)
 * Auth: optional — when present, audience filtering (owners/buyers) applies.
 *
 * Returns { popup: <mapped>|null }
 */
router.get(
  '/active',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const installedVersion =
      (req.query.installedVersion && String(req.query.installedVersion)) ||
      (req.query.version && String(req.query.version)) ||
      undefined;
    const popup = await popups.getActive({
      userId: req.user?.id,
      installedVersion,
    });
    res.json({ popup });
  })
);

/**
 * POST /popups/:id/ack
 * Body: { action?: 'dismiss'|'primary'|'secondary'|'accept_terms', appVersion?: string }
 * Records acknowledgement; for terms_policy also stamps accepted_terms_at.
 */
router.post(
  '/:id/ack',
  requireAuth,
  validate(
    z
      .object({
        action: z.enum(['dismiss', 'primary', 'secondary', 'accept_terms']).optional(),
        appVersion: z.string().optional(),
      })
      .partial()
  ),
  asyncHandler(async (req, res) => {
    const result = await popups.acknowledge(req.params.id, req.user.id, {
      action: req.body.action || 'dismiss',
      appVersion: req.body.appVersion,
    });
    res.json(result);
  })
);

module.exports = router;
