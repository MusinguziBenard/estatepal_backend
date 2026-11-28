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
 * (which already accept https image URLs). The Expo app does this in src/api/upload.ts.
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
    // Resize/compress on Cloudinary's side before storing (phone photos are often 3–8 MB).
    // Every signed param must be sent back unchanged by the app.
    const transformation = 'c_limit,w_1600,h_1600,q_auto';
    const signature = cloudinary.utils.api_sign_request({ folder, timestamp, transformation }, apiSecret);

    res.json({
      uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
      cloudName,
      apiKey,
      timestamp,
      folder,
      transformation,
      signature,
    });
  })
);

module.exports = router;
