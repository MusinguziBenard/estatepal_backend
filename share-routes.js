/**
 * EstatePal share routes (drop into estatepal-backend).
 *
 *   GET /.well-known/assetlinks.json  -> Android App Links verification
 *   GET /listing/:id                  -> rich link preview (OG/Twitter) + Play Store redirect
 *
 * Mount (Express) BEFORE auth middleware, rate limiters that need a token, and any 404 handler:
 *
 *     const share = require('./share-routes');
 *     app.use(share());                 // uses Prisma if available, see getListing below
 *
 * Nothing existing is touched; GET / and every other route keep working.
 * Only PUBLIC fields are read and rendered: title, price, acreage, district/location, first image.
 * Seller phone/email/GPS are never selected from the database and never output.
 */
const fs = require('fs');
const path = require('path');
const express = require('express');

const PACKAGE = 'ug.bunyoro.marketplace';
const PLAY_URL = `https://play.google.com/store/apps/details?id=${PACKAGE}`;
const SITE = process.env.PUBLIC_WEB_ORIGIN || 'https://estatepal-backend.vercel.app';
// Replace with your real banner (1200x630) when you have one. Must be a public https URL.
const DEFAULT_IMAGE = process.env.SHARE_DEFAULT_IMAGE || `${SITE}/estatepal-banner.png`;
// UUIDs, cuids and reference codes: letters, digits, "-" and "_" only.
const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;

const esc = (v) =>
  String(v ?? '').replace(/[&<>"'`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' }[c]));

const ugx = (n) => 'UGX ' + Math.round(Number(n) || 0).toLocaleString('en-UG');

const safeHttps = (u) => {
  try {
    const x = new URL(String(u));
    return x.protocol === 'https:' ? x.toString() : null;
  } catch {
    return null;
  }
};

/**
 * Default data access: Prisma (field names match the mobile API: advertisedValueUGX, acreage, district...).
 * Selects ONLY public columns. If your backend uses something else, pass your own
 * `getListing(id) => { title, price, acreage, location, image } | null` to share().
 */
function defaultGetListing() {
  let prisma;
  return async (id) => {
    if (!prisma) {
      const { PrismaClient } = require('@prisma/client');
      prisma = global.prisma || (global.prisma = new PrismaClient());
    }
    const l = await prisma.listing.findFirst({
      where: { id, status: 'PUBLISHED', unavailableAt: null },
      select: {
        title: true, advertisedValueUGX: true, acreage: true, category: true,
        district: true, subcounty: true, customLocation: true, images: true,
      },
    });
    if (!l) return null;
    const first = Array.isArray(l.images) ? l.images[0] : null;
    return {
      title: l.title,
      price: l.advertisedValueUGX,
      acreage: l.category === 'OTHER' ? null : l.acreage,
      location: l.customLocation || [l.subcounty, l.district].filter(Boolean).join(', '),
      image: typeof first === 'string' ? first : first && first.url,
    };
  };
}

function renderPage({ id, listing }) {
  const title = listing ? listing.title : 'EstatePal – Land & property in Uganda';
  const details = listing
    ? [ugx(listing.price), listing.acreage ? `${Number(listing.acreage)} acres` : null, listing.location]
        .filter(Boolean).join(' · ')
    : 'Find land, sugarcane plantations and property for sale or lease across Uganda.';
  const image = (listing && safeHttps(listing.image)) || DEFAULT_IMAGE;
  const url = `${SITE}/listing/${encodeURIComponent(id)}`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} | EstatePal</title>
<meta name="description" content="${esc(details)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="EstatePal">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(details)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:url" content="${esc(url)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(details)}">
<meta name="twitter:image" content="${esc(image)}">
<meta http-equiv="refresh" content="0;url=${PLAY_URL}">
<style>body{font-family:system-ui,sans-serif;text-align:center;padding:48px 20px;color:#1a1a1a}
a.btn{display:inline-block;margin-top:20px;padding:14px 26px;background:#1B7A3D;color:#fff;border-radius:999px;text-decoration:none;font-weight:600}</style>
</head><body>
<h1>${esc(title)}</h1>
<p>${esc(details)}</p>
<a class="btn" href="${PLAY_URL}">Get EstatePal on Google Play</a>
<script>window.location.replace(${JSON.stringify(PLAY_URL)});</script>
</body></html>`;
}

module.exports = function share({ getListing } = {}) {
  const router = express.Router();
  const lookup = getListing || defaultGetListing();

  // Loaded once at boot. Edit public/.well-known/assetlinks.json (fingerprints), not this file.
  const linksFile = path.join(__dirname, 'public', '.well-known', 'assetlinks.json');
  const assetlinks = fs.readFileSync(linksFile, 'utf8');
  if (/PASTE_/.test(assetlinks)) {
    console.warn('[share] assetlinks.json still has PASTE_ placeholders: Android App Links will NOT verify until you add the real SHA-256 fingerprints.');
  }

  router.get('/.well-known/assetlinks.json', (_req, res) => {
    res.status(200).set({ 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=300' }).send(assetlinks);
  });

  router.get('/listing/:id', async (req, res) => {
    const id = String(req.params.id || '');
    let listing = null;
    if (ID_RE.test(id)) {
      try { listing = await lookup(id); } catch (e) { console.error('[share] lookup failed:', e && e.message); }
    }
    res.status(200).set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=600',
      'Referrer-Policy': 'no-referrer',
    }).send(renderPage({ id: ID_RE.test(id) ? id : '', listing }));
  });

  return router;
};
module.exports.renderPage = renderPage;
module.exports.ID_RE = ID_RE;
