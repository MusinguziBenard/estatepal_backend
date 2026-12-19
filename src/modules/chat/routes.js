const { Router } = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../../utils/errors');
const { validate } = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const chat = require('./service');

const router = Router();

router.get(
  '/threads',
  requireAuth,
  asyncHandler(async (req, res) => {
    const threads = await chat.listThreads(req.user.id);
    res.json(threads);
  })
);

router.post(
  '/open',
  requireAuth,
  validate(z.object({ connectionId: z.string().uuid() })),
  asyncHandler(async (req, res) => {
    const thread = await chat.openByConnection(req.body.connectionId, req.user.id);
    res.json(thread);
  })
);

router.get(
  '/threads/:threadId/messages',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await chat.getMessages(req.params.threadId, req.user.id, {
      cursor: req.query.cursor,
      limit: req.query.limit,
    });
    res.json(result);
  })
);

router.post(
  '/threads/:threadId/messages',
  requireAuth,
  validate(z.object({ body: z.string().min(1).max(2000) })),
  asyncHandler(async (req, res) => {
    const msg = await chat.sendMessage(req.params.threadId, req.user.id, req.body.body);
    res.status(201).json(msg);
  })
);

/** Ephemeral typing — not stored. Body: { isTyping: boolean } */
router.post(
  '/threads/:threadId/typing',
  requireAuth,
  validate(z.object({ isTyping: z.boolean() })),
  asyncHandler(async (req, res) => {
    const result = await chat.signalTyping(req.params.threadId, req.user.id, req.body.isTyping);
    res.json(result);
  })
);

module.exports = router;
