const { Router } = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../../utils/errors');
const { validate } = require('../../middleware/validate');
const { requireAuth, optionalAuth } = require('../../middleware/auth');
const listings = require('./service');

const router = Router();

router.get(
  '/',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const filters = {
      district: req.query.district,
      category: req.query.category,
      transactionType: req.query.transactionType,
      q: req.query.q,
      sort: req.query.sort,
    };
    const result = await listings.list(filters, req.query.cursor, req.user?.id);
    res.json(result);
  })
);

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await listings.mine(req.user.id);
    res.json(items);
  })
);

router.get(
  '/saved',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await listings.saved(req.user.id);
    res.json(items);
  })
);

router.get(
  '/:id/similar',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const items = await listings.similar(req.params.id, req.user?.id);
    res.json(items);
  })
);

router.get(
  '/:id',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const item = await listings.getById(req.params.id, req.user?.id);
    res.json(item);
  })
);

router.post(
  '/:id/like',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await listings.toggleLike(req.params.id, req.user.id);
    res.json(item);
  })
);

router.post(
  '/:id/interest',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await listings.expressInterest(req.params.id, req.user.id);
    res.json(item);
  })
);

/** Owner marks sold / leased / unavailable — removes from feed permanently (for owner) */
router.post(
  '/:id/mark-unavailable',
  requireAuth,
  validate(
    z.object({
      reason: z.enum(['SOLD', 'LEASED', 'OTHER']).default('SOLD'),
    })
  ),
  asyncHandler(async (req, res) => {
    const item = await listings.markUnavailable(req.params.id, req.user.id, req.body);
    res.json(item);
  })
);

/** Owner edit within 2 hours of posting */
router.patch(
  '/:id',
  requireAuth,
  validate(
    z
      .object({
        title: z.string().min(3).optional(),
        description: z.string().max(4000).nullable().optional(),
        acreage: z.number().positive().or(z.string()).optional(),
        unitPrice: z.number().positive().or(z.string()).optional(),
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
        phone: z.string().min(10).optional(),
        whatsapp: z.string().optional(),
        images: z.array(z.string()).min(1).max(5).optional(),
      })
      .partial()
  ),
  asyncHandler(async (req, res) => {
    const body = { ...req.body };
    if (body.acreage != null) body.acreage = Number(body.acreage);
    if (body.unitPrice != null) body.unitPrice = Number(body.unitPrice);
    if (body.leaseYears != null) body.leaseYears = Number(body.leaseYears);
    if (body.caneAgeMonths != null) body.caneAgeMonths = Number(body.caneAgeMonths);
    if (body.harvests != null) body.harvests = Number(body.harvests);
    const item = await listings.ownerUpdate(req.params.id, req.user.id, body);
    res.json(item);
  })
);

router.post(
  '/',
  requireAuth,
  validate(
    z.object({
      title: z.string().min(3),
      description: z.string().max(4000).optional().or(z.literal('')).optional(),
      category: z.enum(['LAND', 'SUGARCANE_PLANTATION']),
      transactionType: z.enum(['SALE', 'LEASE']),
      acreage: z.number().positive().or(z.string()),
      unitPrice: z.number().positive().or(z.string()),
      leaseYears: z.number().optional().or(z.string().optional()),
      caneAgeMonths: z.number().optional().or(z.string().optional()),
      harvests: z.number().optional().or(z.string().optional()),
      district: z.string().min(1),
      subcounty: z.string().min(1),
      customLocation: z.string().optional(),
      gps: z.object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
      }),
      package: z.enum(['STANDARD', 'PREMIUM']).default('STANDARD'),
      ownership: z.enum(['OWNER', 'BROKER']),
      images: z.array(z.string()).min(1).max(5),
      phone: z.string().min(10),
      whatsapp: z.string().optional(),
    })
  ),
  asyncHandler(async (req, res) => {
    const body = {
      ...req.body,
      acreage: Number(req.body.acreage),
      unitPrice: Number(req.body.unitPrice),
      leaseYears: req.body.leaseYears != null ? Number(req.body.leaseYears) : undefined,
      caneAgeMonths: req.body.caneAgeMonths != null ? Number(req.body.caneAgeMonths) : undefined,
      harvests: req.body.harvests != null ? Number(req.body.harvests) : undefined,
      description: req.body.description || undefined,
    };
    const created = await listings.create(body, req.user.id);
    res.status(201).json(created);
  })
);

module.exports = router;
