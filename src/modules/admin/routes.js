const { Router } = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../../utils/errors');
const { validate } = require('../../middleware/validate');
const { requireAuth, requireAdmin } = require('../../middleware/auth');
const admin = require('./service');

const router = Router();
router.use(requireAuth, requireAdmin);

router.get(
  '/dashboard',
  asyncHandler(async (_req, res) => {
    res.json(await admin.dashboard());
  })
);

router.get(
  '/proofs',
  asyncHandler(async (_req, res) => {
    res.json(await admin.listPendingProofs());
  })
);

router.post(
  '/proofs/:id/review',
  validate(
    z.object({
      approve: z.boolean(),
      note: z.string().optional(),
    })
  ),
  asyncHandler(async (req, res) => {
    const result = await admin.reviewProof(req.params.id, req.user.id, req.body);
    res.json(result);
  })
);

router.get(
  '/listings',
  asyncHandler(async (req, res) => {
    res.json(await admin.listListings({ status: req.query.status, q: req.query.q }));
  })
);

router.post(
  '/listings/:id/approve',
  validate(z.object({ note: z.string().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.approveListing(req.params.id, req.user.id, req.body || {}));
  })
);

router.post(
  '/listings/:id/reject',
  validate(z.object({ reason: z.string().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.rejectListing(req.params.id, req.user.id, req.body || {}));
  })
);

// Hard-delete listing in any status (including PUBLISHED / approved)
router.delete(
  '/listings/:id',
  asyncHandler(async (req, res) => {
    res.json(await admin.deleteListing(req.params.id, req.user.id));
  })
);

// Update listing details and/or replace images (any status)
router.patch(
  '/listings/:id',
  validate(
    z
      .object({
        title: z.string().min(3).optional(),
        description: z.string().max(4000).nullable().optional(),
        category: z.enum(['LAND', 'SUGARCANE_PLANTATION', 'OTHER']).optional(),
        transactionType: z.enum(['SALE', 'LEASE']).optional(),
        acreage: z.number().positive().or(z.string()).optional(),
        unitPrice: z.number().positive().or(z.string()).optional(),
        advertisedValueUGX: z.number().positive().or(z.string()).optional(),
        leaseYears: z.number().nullable().or(z.string()).optional(),
        caneAgeMonths: z.number().nullable().or(z.string()).optional(),
        harvests: z.number().nullable().or(z.string()).optional(),
        district: z.string().min(1).optional(),
        subcounty: z.string().min(1).optional(),
        customLocation: z.string().nullable().optional(),
        gps: z
          .object({
            latitude: z.number().optional(),
            longitude: z.number().optional(),
          })
          .optional(),
        ownership: z.enum(['OWNER', 'BROKER']).optional(),
        package: z.enum(['STANDARD', 'PREMIUM']).optional(),
        status: z
          .enum([
            'DRAFT',
            'AWAITING_PAYMENT',
            'PROOF_SUBMITTED',
            'UNDER_REVIEW',
            'PUBLISHED',
            'IN_DEAL',
            'PENDING_REAPPROVAL',
            'EXPIRED',
            'SOLD',
            'LEASED',
            'REJECTED',
            'UNAVAILABLE',
          ])
          .optional(),
        contactPhone: z.string().optional(),
        contactWhatsapp: z.string().nullable().optional(),
        contactName: z.string().nullable().optional(),
        rejectionReason: z.string().nullable().optional(),
        // Full replace: mix of existing https URLs + new data: base64 uploads
        images: z.array(z.string()).min(1).max(8).optional(),
      })
      .partial()
  ),
  asyncHandler(async (req, res) => {
    const body = { ...req.body };
    if (body.acreage != null) body.acreage = Number(body.acreage);
    if (body.unitPrice != null) body.unitPrice = Number(body.unitPrice);
    if (body.advertisedValueUGX != null) body.advertisedValueUGX = Number(body.advertisedValueUGX);
    if (body.leaseYears != null && body.leaseYears !== '') body.leaseYears = Number(body.leaseYears);
    if (body.caneAgeMonths != null && body.caneAgeMonths !== '') body.caneAgeMonths = Number(body.caneAgeMonths);
    if (body.harvests != null && body.harvests !== '') body.harvests = Number(body.harvests);
    res.json(await admin.updateListing(req.params.id, req.user.id, body));
  })
);

router.get(
  '/users',
  asyncHandler(async (req, res) => {
    res.json(await admin.listUsers({ q: req.query.q }));
  })
);

// Pending ID-photo verifications awaiting manual review.
router.get(
  '/verifications',
  asyncHandler(async (_req, res) => {
    res.json(await admin.listVerifications());
  })
);

router.post(
  '/users/:id/role',
  validate(z.object({ role: z.enum(['user', 'admin']) })),
  asyncHandler(async (req, res) => {
    res.json(await admin.setUserRole(req.params.id, req.body.role, req.user.id));
  })
);

router.post(
  '/users/:id/identity',
  validate(z.object({ status: z.enum(['NONE', 'PENDING', 'VERIFIED', 'REJECTED']), reason: z.string().optional() })),
  asyncHandler(async (req, res) => {
    res.json(await admin.setIdentityStatus(req.params.id, req.body.status, req.user.id, { reason: req.body.reason }));
  })
);


// Engagement: push "still available" reminders to all users
router.post(
  '/listings/remind',
  asyncHandler(async (req, res) => {
    res.json(await admin.sendListingReminder(req.body?.listingId || null, req.user.id));
  })
);

router.post(
  '/listings/:id/remind',
  asyncHandler(async (req, res) => {
    res.json(await admin.sendListingReminder(req.params.id, req.user.id));
  })
);

// Admin can reopen a listing that owner marked unavailable
router.post(
  '/listings/:id/reopen',
  asyncHandler(async (req, res) => {
    res.json(await admin.reopenListing(req.params.id, req.user.id));
  })
);

// Contact / connection requests (visible even before payment proof)
router.get(
  '/connections',
  asyncHandler(async (req, res) => {
    res.json(await admin.listConnections({ status: req.query.status }));
  })
);

router.post(
  '/connections/:id/unlock',
  validate(z.object({ note: z.string().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.unlockConnection(req.params.id, req.user.id, req.body || {}));
  })
);

router.post(
  '/connections/:id/reject',
  validate(z.object({ reason: z.string().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.rejectConnection(req.params.id, req.user.id, req.body || {}));
  })
);


router.post(
  '/listings/:id/renew',
  validate(z.object({ days: z.number().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.renewListing(req.params.id, req.user.id, req.body || {}));
  })
);

router.post(
  '/listings/:id/unpublish',
  validate(z.object({ reason: z.string().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.unpublishListing(req.params.id, req.user.id, req.body || {}));
  })
);

router.post(
  '/listings/:id/unlock-edit',
  asyncHandler(async (req, res) => {
    res.json(await admin.unlockOwnerEdit(req.params.id, req.user.id));
  })
);

router.post(
  '/broadcast',
  validate(z.object({ title: z.string().min(1).max(80), body: z.string().min(1).max(200), data: z.record(z.any()).optional() })),
  asyncHandler(async (req, res) => {
    res.json(await admin.broadcastPush(req.user.id, req.body));
  })
);

router.post(
  '/connections/:id/mark-failed',
  validate(z.object({ reason: z.string().optional() }).partial()),
  asyncHandler(async (req, res) => {
    res.json(await admin.adminMarkConnectionFailed(req.params.id, req.user.id, req.body || {}));
  })
);

router.delete(
  '/connections/:id',
  asyncHandler(async (req, res) => {
    res.json(await admin.deleteConnection(req.params.id, req.user.id));
  })
);

// ─── Pop-ups / Announcements (v7) ───────────────────────────────────────────
const popups = require('../popups/service');

router.get(
  '/popups',
  asyncHandler(async (req, res) => {
    const activeOnly =
      req.query.active === 'true' ? true : req.query.active === 'false' ? false : undefined;
    res.json(await popups.listAll({ activeOnly }));
  })
);

router.get(
  '/popups/presets/:type',
  asyncHandler(async (req, res) => {
    res.json(popups.presetDraft(req.params.type));
  })
);

router.get(
  '/popups/:id',
  asyncHandler(async (req, res) => {
    res.json(await popups.getById(req.params.id));
  })
);

router.post(
  '/popups',
  validate(
    z.object({
      presetType: z.enum(['app_update', 'in_app_navigation', 'terms_policy', 'promo_campaign', 'custom']).optional(),
      title: z.string().min(1).max(200),
      body: z.string().min(1).max(4000),
      imageUrl: z.string().max(1000).nullable().optional(),
      learnMoreText: z.string().max(80).nullable().optional(),
      learnMoreUrl: z.string().max(1000).nullable().optional(),
      primaryButtonText: z.string().min(1).max(60).optional(),
      primaryActionType: z.enum(['in_app_route', 'external_url', 'play_store_update', 'dismiss_only']).optional(),
      primaryActionTarget: z.string().max(500).nullable().optional(),
      secondaryButtonText: z.string().max(60).nullable().optional(),
      secondaryActionType: z.enum(['dismiss_only', 'in_app_route', 'external_url']).nullable().optional(),
      secondaryActionTarget: z.string().max(500).nullable().optional(),
      targetAudience: z.enum(['all', 'owners', 'buyers']).optional(),
      minRequiredVersion: z.string().max(32).nullable().optional(),
      latestVersion: z.string().max(32).nullable().optional(),
      isBlocking: z.boolean().optional(),
      frequency: z.enum(['once_per_user', 'once_per_version', 'every_open_until_dismissed']).optional(),
      isActive: z.boolean().optional(),
      expiresAt: z.string().max(40).nullable().optional(),
      priority: z.number().int().min(0).max(1000).optional(),
    })
  ),
  asyncHandler(async (req, res) => {
    res.status(201).json(await popups.create(req.body, req.user.id));
  })
);

router.patch(
  '/popups/:id',
  validate(
    z
      .object({
        presetType: z.enum(['app_update', 'in_app_navigation', 'terms_policy', 'promo_campaign', 'custom']).optional(),
        title: z.string().min(1).max(200).optional(),
        body: z.string().min(1).max(4000).optional(),
        imageUrl: z.string().max(1000).nullable().optional(),
        learnMoreText: z.string().max(80).nullable().optional(),
        learnMoreUrl: z.string().max(1000).nullable().optional(),
        primaryButtonText: z.string().min(1).max(60).optional(),
        primaryActionType: z.enum(['in_app_route', 'external_url', 'play_store_update', 'dismiss_only']).optional(),
        primaryActionTarget: z.string().max(500).nullable().optional(),
        secondaryButtonText: z.string().max(60).nullable().optional(),
        secondaryActionType: z.enum(['dismiss_only', 'in_app_route', 'external_url']).nullable().optional(),
        secondaryActionTarget: z.string().max(500).nullable().optional(),
        targetAudience: z.enum(['all', 'owners', 'buyers']).optional(),
        minRequiredVersion: z.string().max(32).nullable().optional(),
        latestVersion: z.string().max(32).nullable().optional(),
        isBlocking: z.boolean().optional(),
        frequency: z.enum(['once_per_user', 'once_per_version', 'every_open_until_dismissed']).optional(),
        isActive: z.boolean().optional(),
        expiresAt: z.string().max(40).nullable().optional(),
        priority: z.number().int().min(0).max(1000).optional(),
      })
      .partial()
  ),
  asyncHandler(async (req, res) => {
    res.json(await popups.update(req.params.id, req.body, req.user.id));
  })
);

router.post(
  '/popups/:id/activate',
  asyncHandler(async (req, res) => {
    res.json(await popups.setActive(req.params.id, true));
  })
);

router.post(
  '/popups/:id/deactivate',
  asyncHandler(async (req, res) => {
    res.json(await popups.setActive(req.params.id, false));
  })
);

router.delete(
  '/popups/:id',
  asyncHandler(async (req, res) => {
    res.json(await popups.remove(req.params.id));
  })
);

module.exports = router;
