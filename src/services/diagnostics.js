/**
 * Connectivity diagnostics, shared by GET /health/deep (Vercel) and `npm run check` (local).
 * Replaces the old boot-time "startup checks" — serverless has no boot step, and a
 * Cloudinary upload on every cold start would only make cold starts slower.
 */
const config = require('../config');

async function runChecks({ cloudinaryUpload = false } = {}) {
  const checks = {};

  // Supabase REST (service-role key) — this is what the whole API runs on.
  try {
    const { supabase } = require('../db/supabase');
    const { error } = await supabase.from('users').select('id').limit(1);
    if (error) throw error;
    checks.supabase = { ok: true };
  } catch (err) {
    checks.supabase = { ok: false, error: err?.message || String(err) };
  }

  // Realtime broadcast (sends a harmless "ping" on the public channel).
  try {
    const { ping } = require('./realtime');
    const r = await ping();
    checks.realtime = r.ok ? { ok: true } : { ok: false, error: r.error || `status ${r.status}` };
  } catch (err) {
    checks.realtime = { ok: false, error: err?.message || String(err) };
  }

  // Cloudinary: config presence (cheap). Optional real upload for local `npm run check`.
  const c = config.cloudinary;
  const cloudinaryConfigured = !!(c.cloudName && c.apiKey && c.apiSecret);
  checks.cloudinary = { ok: cloudinaryConfigured, configured: cloudinaryConfigured };
  if (cloudinaryConfigured && cloudinaryUpload) {
    try {
      const { uploadImage } = require('./cloudinary');
      const sample =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAoMBgDTD2qgAAAAASUVORK5CYII=';
      const url = await uploadImage(Buffer.from(sample, 'base64'), {
        folder: 'estatepal/_healthcheck',
        publicId: `check-${Date.now()}`,
      });
      checks.cloudinary = { ok: url.includes('res.cloudinary.com'), configured: true };
    } catch (err) {
      checks.cloudinary = { ok: false, configured: true, error: err?.error?.message || err?.message };
    }
  }

  // Email provider
  const provider = process.env.BREVO_API_KEY
    ? 'brevo'
    : process.env.RESEND_API_KEY
      ? 'resend'
      : config.smtp.host && config.smtp.user && config.smtp.pass
        ? 'smtp'
        : null;
  checks.email = { ok: !!provider, provider };

  // Optional: raw Postgres (only if DATABASE_URL is set; the API itself does not need it).
  if (process.env.DATABASE_URL) {
    try {
      const { sql } = require('../db/sql');
      await sql`select 1`;
      checks.postgres = { ok: true };
    } catch (err) {
      checks.postgres = { ok: false, error: err?.message };
    }
  }

  const ok = Object.values(checks).every((x) => x.ok);
  return { ok, env: config.env, checks };
}

module.exports = { runChecks };
