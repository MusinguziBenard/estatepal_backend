const { Router } = require('express');
const { z } = require('zod');
const { v2: cloudinary } = require('cloudinary');
const { asyncHandler } = require('../../utils/errors');
const { validate } = require('../../middleware/validate');
const { requireAuth } = require('../../middleware/auth');
const config = require('../../config');

const router = Router();

// Same folders the server-side uploads already use.
const FOLDERS = {
  listing: 'estatepal/listings',
  profile: 'estatepal/profiles',
  verification: 'estatepal/verification',
};

/**
 * POST /uploads/sign   { purpose: 'listing' | 'profile' | 'verification' }
 *
 * Vercel rejects request bodies over 4.5 MB, and phone photos sent as base64 blow past
 * that quickly. Instead the app asks for a short-lived signed upload, sends the photo
 * straight to Cloudinary, then passes the returned https URL to the normal endpoints
 * (which already accept https image URLs). See client/uploadImage.js.
 */
router.post(
  '/sign',
  requireAuth,
  validate(z.object({ purpose: z.enum(['listing', 'profile', 'verification']).default('listing') })),
  asyncHandler(async (req, res) => {
    const { cloudName, apiKey, apiSecret } = config.cloudinary;
    if (!cloudName || !apiKey || !apiSecret) {
      return res.status(503).json({
        message: 'Image uploads are not configured on the server.',
        code: 'UPLOADS_NOT_CONFIGURED',
      });
    }
    const folder = FOLDERS[req.body.purpose];
    const timestamp = Math.round(Date.now() / 1000);
    const signature = cloudinary.utils.api_sign_request({ folder, timestamp }, apiSecret);

    res.json({
      uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      cloudName,
      apiKey,
      timestamp,
      folder,
      signature,
    });
  })
);

module.exports = router;
