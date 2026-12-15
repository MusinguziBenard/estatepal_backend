const { Router } = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../../utils/errors');
const { validate } = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const connections = require('./service');

const router = Router();

router.post(
  '/',
  requireAuth,
  validate(z.object({ listingId: z.string().uuid() })),
  asyncHandler(async (req, res) => {
    const c = await connections.request(req.body.listingId, req.user.id);
    res.status(201).json(c);
  })
);

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const list = await connections.mine(req.user.id);
    res.json(list);
  })
);

router.get(
  '/received',
  requireAuth,
  asyncHandler(async (req, res) => {
    const list = await connections.received(req.user.id, req.query.listingId);
    res.json(list);
  })
);

router.post(
  '/:id/mark-failed',
  requireAuth,
  validate(z.object({ reason: z.string().max(200).optional() }).partial()),
  asyncHandler(async (req, res) => {
    const result = await connections.markFailed(req.params.id, req.user.id, {
      reason: req.body?.reason,
      isAdmin: req.user.role === 'admin',
    });
    res.json(result);
  })
);


router.delete(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await connections.remove(req.params.id, req.user.id, {
      isAdmin: req.user.role === 'admin',
    });
    res.json(result);
  })
);

module.exports = router;
