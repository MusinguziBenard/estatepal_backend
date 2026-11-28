/**
 * Realtime layer for Vercel (replaces Socket.IO).
 *
 * Serverless functions can't hold WebSocket connections, so realtime is delivered by
 * Supabase Realtime *Broadcast*:
 *   - the API publishes events with one small HTTPS call (no socket needed server-side)
 *   - the mobile app subscribes to channels directly with @supabase/supabase-js
 *
 * Security model (the app uses its own session tokens, not Supabase Auth):
 *   - channel names for private rooms are HMAC-derived and unguessable; the app learns
 *     its own channel names from the authenticated GET /realtime/config
 *   - payloads are deliberately tiny "something changed" signals (ids / status), never
 *     personal data. The app reacts by re-fetching through the normal authenticated API.
 *
 * Room → channel mapping (same room names the old Socket.IO code used):
 *   null / public   → "pub"
 *   "admin"         → "adm_<hmac>"
 *   "user:<id>"     → "usr_<hmac(id)>"
 *   "listing:<id>"  → "lst_<id>"
 */
const crypto = require('crypto');
const config = require('../config');
const { waitUntil } = require('../utils/background');

const TIMEOUT_MS = 5000;

function secret() {
  // Set REALTIME_SECRET in production. Falls back to the service-role key (server-only).
  return process.env.REALTIME_SECRET || config.supabase.serviceRoleKey || 'dev-only-insecure-secret';
}

function digest(scope, id) {
  return crypto.createHmac('sha256', secret()).update(`${scope}:${id}`).digest('hex').slice(0, 32);
}

function topicFor(room) {
  if (!room) return 'pub';
  if (room === 'admin') return `adm_${digest('admin', 'all')}`;
  if (room.startsWith('user:')) return `usr_${digest('user', room.slice(5))}`;
  if (room.startsWith('listing:')) return `lst_${room.slice(8)}`;
  return null;
}

/** Channel names this user may listen to (returned by GET /realtime/config). */
function channelsFor(user) {
  const channels = {
    public: topicFor(null),
    user: topicFor(`user:${user.id}`),
  };
  if (user.role === 'admin') channels.admin = topicFor('admin');
  return channels;
}

function broadcastKey() {
  return config.supabase.anonKey || config.supabase.serviceRoleKey;
}

async function send(messages) {
  const base = config.supabase.url;
  const key = broadcastKey();
  if (!base || !key) return { ok: false, skipped: true, error: 'Supabase URL/key not configured' };

  const headers = { 'Content-Type': 'application/json', apikey: key };
  // Legacy JWT-style keys also go in Authorization; new sb_* keys are not JWTs.
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${base.replace(/\/$/, '')}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn('[realtime] broadcast failed', res.status, body.slice(0, 200));
      return { ok: false, status: res.status, error: body.slice(0, 200) };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    console.warn('[realtime] broadcast error', err?.message || err);
    return { ok: false, error: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Publish an event to a room. Never throws. Kept alive past the response via waitUntil.
 * @param {string|null} room  null = everyone, 'admin', 'user:<id>', 'listing:<id>'
 */
function publish(room, event, payload = {}) {
  const topic = topicFor(room);
  if (!topic) return Promise.resolve({ ok: false, error: `unknown room ${room}` });
  return waitUntil(send([{ topic, event, payload, private: false }]));
}

/** Diagnostics for /health/deep */
async function ping() {
  return send([{ topic: 'pub', event: 'ping', payload: { at: new Date().toISOString() }, private: false }]);
}

module.exports = { publish, channelsFor, topicFor, ping };
