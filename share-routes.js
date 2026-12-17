/**
 * EstatePal share routes (drop into estatepal-backend).
 *
 *   GET /.well-known/assetlinks.json  -> Android App Links verification
 *   GET /listing/:id                  -> rich link preview (OG/Twitter) + Play Store redirect
 *
 * Mount (Express) BEFORE auth middleware, rate limiters that need a token, and any 404 handler:
 *
 *     const share = require('./share-routes');
 *     app.use(share());                 // reads listings from Supabase (SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)
 *
 * Nothing existing is touched; GET / and every other route keep working.
 * Only PUBLIC fields are read and rendered: title, price, acreage, district/location, first image.
 * Seller phone/email/GPS are never selected from the database and never output.
 */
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
 * Default data access: Supabase (service-role key, server side only).
 * Env vars (you already have these for the backend): SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
 * Optional: SUPABASE_LISTINGS_TABLE to force the table name.
 * It tries the table/column spellings below and remembers the first one that works, so it
 * copes with camelCase (Prisma-style) or snake_case columns. Only PUBLIC columns are selected.
 * Edit TABLES / COLS if your schema differs.
 */
const TABLES = [process.env.SUPABASE_LISTINGS_TABLE, 'Listing', 'listings', 'Listings'].filter(Boolean);
const COLS = [
  // camelCase (unlikely on this backend)
  { sel: 'title,advertisedValueUGX,acreage,category,district,subcounty,customLocation,images,status,unavailableAt,feedLockedAt',
    map: (r) => ({ price: r.advertisedValueUGX, custom: r.customLocation, gone: r.unavailableAt || r.feedLockedAt }) },
  // snake_case — matches EstatePal schema.sql + migrations
  { sel: 'title,advertised_value_ugx,acreage,category,district,subcounty,custom_location,images,status,unavailable_at,feed_locked_at',
    map: (r) => ({ price: r.advertised_value_ugx, custom: r.custom_location, gone: r.unavailable_at || r.feed_locked_at }) },
];

function supabaseGetListing(client) {
  let working = null; // { table, cols } once a combination succeeds
  return async (id) => {
    if (!client) {
      try {
        // Reuse the app's service-role client when share-routes is mounted from src/app.js
        client = require('./src/db/supabase').supabase;
      } catch (_) {
        const { createClient } = require('@supabase/supabase-js');
        client = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
          auth: { persistSession: false },
        });
      }
    }
    const combos = working ? [working]
      : TABLES.flatMap((table) => COLS.map((cols) => ({ table, cols })));
    let row = null, hit = null, lastErr = null;
    for (const c of combos) {
      const { data, error } = await client.from(c.table).select(c.cols.sel).eq('id', id).maybeSingle();
      if (error) { lastErr = error; continue; }
      hit = c; row = data; break;
    }
    if (!hit) throw new Error('no listings table/columns matched: ' + (lastErr && lastErr.message));
    working = hit;
    if (!row || row.status !== 'PUBLISHED') return null;
    const m = hit.cols.map(row);
    if (m.gone) return null;
    let imgs = row.images;
    if (typeof imgs === 'string') { try { imgs = JSON.parse(imgs); } catch { imgs = [imgs]; } }
    const first = Array.isArray(imgs) ? imgs[0] : null;
    return {
      title: row.title,
      price: m.price,
      acreage: row.category === 'OTHER' ? null : row.acreage,
      location: m.custom || [row.subcounty, row.district].filter(Boolean).join(', '),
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
  const lookup = getListing || supabaseGetListing();

  // require() (not fs) so Vercel always bundles the file. Edit public/.well-known/assetlinks.json, not this file.
  const assetlinks = JSON.stringify(require('./public/.well-known/assetlinks.json'), null, 2);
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
module.exports.supabaseGetListing = supabaseGetListing;