-- EstatePal schema for Supabase (PostgreSQL)
-- Run in Supabase SQL editor or via scripts/migrate.js

-- Extensions
CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ─── Users (app profile; auth can use phone OTP via our layer or Supabase Auth) ───
CREATE TABLE IF NOT EXISTS users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone         TEXT NOT NULL UNIQUE,
  name          TEXT,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  identity_verification_status TEXT NOT NULL DEFAULT 'NONE'
    CHECK (identity_verification_status IN ('NONE', 'PENDING', 'VERIFIED', 'REJECTED')),
  accepted_terms_at TIMESTAMPTZ,
  push_tokens   JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_users_phone ON users (phone);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);

-- ─── OTP codes (short-lived) ───
CREATE TABLE IF NOT EXISTS otp_codes (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone      TEXT NOT NULL,
  code       TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used       BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_codes (phone, used);

-- ─── Sessions / tokens (simple bearer tokens stored hashed) ───
CREATE TABLE IF NOT EXISTS sessions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_hash ON sessions (token_hash);

-- ─── Listings ───
CREATE TABLE IF NOT EXISTS listings (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seller_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title                TEXT NOT NULL,
  category             TEXT NOT NULL CHECK (category IN ('LAND', 'SUGARCANE_PLANTATION')),
  transaction_type     TEXT NOT NULL CHECK (transaction_type IN ('SALE', 'LEASE')),
  acreage              NUMERIC(12, 2) NOT NULL,
  advertised_value_ugx BIGINT NOT NULL,
  unit_price           BIGINT,
  lease_years          INT,
  district             TEXT NOT NULL,
  subcounty            TEXT NOT NULL,
  custom_location      TEXT,
  gps_lat              DOUBLE PRECISION,
  gps_lng              DOUBLE PRECISION,
  images               JSONB NOT NULL DEFAULT '[]'::jsonb,
  status               TEXT NOT NULL DEFAULT 'DRAFT'
    CHECK (status IN (
      'DRAFT','AWAITING_PAYMENT','PROOF_SUBMITTED','UNDER_REVIEW',
      'PUBLISHED','EXPIRED','SOLD','LEASED','REJECTED'
    )),
  ownership            TEXT NOT NULL CHECK (ownership IN ('OWNER', 'BROKER')),
  package              TEXT NOT NULL DEFAULT 'STANDARD' CHECK (package IN ('STANDARD', 'PREMIUM')),
  fee_ugx              INT,
  reference            TEXT UNIQUE,
  contact_name         TEXT,
  contact_phone        TEXT,
  contact_whatsapp     TEXT,
  likes_count          INT NOT NULL DEFAULT 0,
  views_count          INT NOT NULL DEFAULT 0,
  requests_count       INT NOT NULL DEFAULT 0,
  rejection_reason     TEXT,
  published_at         TIMESTAMPTZ,
  expires_at           TIMESTAMPTZ,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_listings_status ON listings (status);
CREATE INDEX IF NOT EXISTS idx_listings_seller ON listings (seller_id);
CREATE INDEX IF NOT EXISTS idx_listings_district ON listings (district);
CREATE INDEX IF NOT EXISTS idx_listings_category ON listings (category);
CREATE INDEX IF NOT EXISTS idx_listings_published ON listings (published_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_listings_search ON listings
  USING gin (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(district,'') || ' ' || coalesce(subcounty,'') || ' ' || coalesce(custom_location,'')));

-- ─── Likes (saved) ───
CREATE TABLE IF NOT EXISTS listing_likes (
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, listing_id)
);

-- ─── Connections (contact unlock requests) ───
CREATE TABLE IF NOT EXISTS connections (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id       UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  requester_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status           TEXT NOT NULL DEFAULT 'AWAITING_PAYMENT'
    CHECK (status IN ('AWAITING_PAYMENT','PROOF_SUBMITTED','UNLOCKED','REJECTED')),
  fee_ugx          INT NOT NULL,
  reference        TEXT NOT NULL UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, requester_id)
);

CREATE INDEX IF NOT EXISTS idx_connections_requester ON connections (requester_id);
CREATE INDEX IF NOT EXISTS idx_connections_listing ON connections (listing_id);

-- ─── Payment proofs ───
CREATE TABLE IF NOT EXISTS payment_proofs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  reference_code  TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('LISTING', 'CONNECTION')),
  listing_id      UUID REFERENCES listings(id) ON DELETE SET NULL,
  connection_id   UUID REFERENCES connections(id) ON DELETE SET NULL,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  transaction_id  TEXT NOT NULL,
  payer_phone     TEXT,
  status          TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'VERIFIED', 'REJECTED')),
  reviewed_by     UUID REFERENCES users(id),
  reviewed_at     TIMESTAMPTZ,
  note            TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_proofs_status ON payment_proofs (status);
CREATE INDEX IF NOT EXISTS idx_proofs_ref ON payment_proofs (reference_code);

-- ─── Devices (explicit push token registry) ───
CREATE TABLE IF NOT EXISTS devices (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  push_token  TEXT NOT NULL,
  platform    TEXT NOT NULL DEFAULT 'android',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, push_token)
);

-- ─── Admin audit log ───
CREATE TABLE IF NOT EXISTS admin_actions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id    UUID NOT NULL REFERENCES users(id),
  action      TEXT NOT NULL,
  entity_type TEXT,
  entity_id   UUID,
  meta        JSONB DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ─── updated_at trigger ───
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_users_updated ON users;
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_listings_updated ON listings;
CREATE TRIGGER trg_listings_updated BEFORE UPDATE ON listings
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_connections_updated ON connections;
CREATE TRIGGER trg_connections_updated BEFORE UPDATE ON connections
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ─── Auth/profile upgrade: email + password + profile picture + ID verification ───
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_photo_url TEXT;          -- private: never returned in public payloads
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_submitted_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS identity_rejection_reason TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS notifications_enabled BOOLEAN NOT NULL DEFAULT true; -- Play policy: user-controllable

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email) WHERE email IS NOT NULL;

-- ─── Email verification codes (self-serve) ───
CREATE TABLE IF NOT EXISTS email_codes (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email      TEXT NOT NULL,
  code       TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used       BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_email_codes_user ON email_codes (user_id, used);

-- ─── v3: phone verification + ID verification name field (matches frontend contract) ───
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS id_full_name TEXT; -- name as given on the submitted national ID photo

-- ─── v4: listing detail fields (description, cane age, harvests/cuttings) ───
ALTER TABLE listings ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS cane_age_months INT;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS harvests INT;

-- Optional search boost for description
DROP INDEX IF EXISTS idx_listings_search;
CREATE INDEX IF NOT EXISTS idx_listings_search ON listings
  USING gin (to_tsvector('english',
    coalesce(title,'') || ' ' ||
    coalesce(description,'') || ' ' ||
    coalesce(district,'') || ' ' ||
    coalesce(subcounty,'') || ' ' ||
    coalesce(custom_location,'')));
-- EstatePal v5 — Engagement, unavailable, edit window, in-app chat
-- Safe to run on production (additive, IF NOT EXISTS / IF NOT EXISTS columns)

-- 1. Expand listing status for permanent removal from feed
ALTER TABLE listings DROP CONSTRAINT IF EXISTS listings_status_check;
ALTER TABLE listings ADD CONSTRAINT listings_status_check
  CHECK (status IN (
    'DRAFT','AWAITING_PAYMENT','PROOF_SUBMITTED','UNDER_REVIEW',
    'PUBLISHED','EXPIRED','SOLD','LEASED','REJECTED','UNAVAILABLE'
  ));

-- Owner can mark unavailable (sold/leased/other). Once set, only admin can reverse.
ALTER TABLE listings ADD COLUMN IF NOT EXISTS unavailable_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS unavailable_reason TEXT; -- SOLD | LEASED | OTHER | ADMIN
ALTER TABLE listings ADD COLUMN IF NOT EXISTS unavailable_by UUID REFERENCES users(id);

-- Track last edit by owner (2-hour window from created_at)
ALTER TABLE listings ADD COLUMN IF NOT EXISTS last_owner_edit_at TIMESTAMPTZ;

-- Interest / soft engagement counters (for push copy)
ALTER TABLE listings ADD COLUMN IF NOT EXISTS interests_count INT NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_listings_unavailable ON listings (unavailable_at) WHERE unavailable_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_listings_status_published ON listings (status, published_at DESC) WHERE status = 'PUBLISHED';

-- 2. In-app chat (WhatsApp-style, only after UNLOCKED connection, auto-closes on unavailable)
CREATE TABLE IF NOT EXISTS chat_threads (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id    UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  connection_id UUID NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
  buyer_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  seller_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  closed_at     TIMESTAMPTZ,           -- set when listing becomes UNAVAILABLE/SOLD/LEASED
  closed_reason TEXT,
  last_message_at TIMESTAMPTZ,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (connection_id)
);

CREATE INDEX IF NOT EXISTS idx_chat_threads_buyer ON chat_threads (buyer_id);
CREATE INDEX IF NOT EXISTS idx_chat_threads_seller ON chat_threads (seller_id);
CREATE INDEX IF NOT EXISTS idx_chat_threads_listing ON chat_threads (listing_id);

CREATE TABLE IF NOT EXISTS chat_messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id   UUID NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
  sender_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body        TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON chat_messages (thread_id, created_at DESC);

-- 3. Soft interest / "I'm interested" without full unlock (optional engagement)
CREATE TABLE IF NOT EXISTS listing_interests (
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id  UUID NOT NULL REFERENCES listings(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, listing_id)
);

CREATE INDEX IF NOT EXISTS idx_listing_interests_listing ON listing_interests (listing_id);

-- 4. Simple notification log to reduce duplicate pushes in short windows (optional, best-effort)
CREATE TABLE IF NOT EXISTS push_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  event_key   TEXT NOT NULL,          -- e.g. listing.viewed:uuid:user
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_log_key_time ON push_log (event_key, created_at DESC);

-- Cleanup old push_log rows can be done periodically by admin/cron
-- DELETE FROM push_log WHERE created_at < now() - interval '7 days';

COMMENT ON TABLE chat_threads IS 'In-app chat after connection unlock. Closes permanently when listing is marked unavailable.';
COMMENT ON COLUMN listings.unavailable_at IS 'When set, listing leaves public feed and chats close. Only admin can reopen.';

-- end v5

-- ═══════════════════════════════════════════════════════════════════════════
-- v7: Admin-controlled in-app pop-ups (also in sql/migration_v7_popups.sql)
-- ═══════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS popups (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  preset_type               TEXT NOT NULL DEFAULT 'custom'
    CHECK (preset_type IN (
      'app_update', 'in_app_navigation', 'terms_policy', 'promo_campaign', 'custom'
    )),
  title                     TEXT NOT NULL,
  body                      TEXT NOT NULL,
  image_url                 TEXT,
  learn_more_text           TEXT,
  learn_more_url            TEXT,
  primary_button_text       TEXT NOT NULL DEFAULT 'OK',
  primary_action_type       TEXT NOT NULL DEFAULT 'dismiss_only'
    CHECK (primary_action_type IN (
      'in_app_route', 'external_url', 'play_store_update', 'dismiss_only'
    )),
  primary_action_target     TEXT,
  secondary_button_text     TEXT,
  secondary_action_type     TEXT
    CHECK (
      secondary_action_type IS NULL
      OR secondary_action_type IN ('dismiss_only', 'in_app_route', 'external_url')
    ),
  secondary_action_target   TEXT,
  target_audience           TEXT NOT NULL DEFAULT 'all'
    CHECK (target_audience IN ('all', 'owners', 'buyers')),
  min_required_version      TEXT,
  latest_version            TEXT,
  is_blocking               BOOLEAN NOT NULL DEFAULT false,
  frequency                 TEXT NOT NULL DEFAULT 'once_per_user'
    CHECK (frequency IN (
      'once_per_user', 'once_per_version', 'every_open_until_dismissed'
    )),
  is_active                 BOOLEAN NOT NULL DEFAULT true,
  expires_at                TIMESTAMPTZ,
  priority                  INT NOT NULL DEFAULT 0,
  created_by                UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_popups_active
  ON popups (is_active, priority DESC, created_at DESC)
  WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_popups_expires
  ON popups (expires_at)
  WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_popups_audience
  ON popups (target_audience)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS popup_acknowledgements (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  popup_id    UUID NOT NULL REFERENCES popups(id) ON DELETE CASCADE,
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action      TEXT NOT NULL DEFAULT 'dismiss'
    CHECK (action IN ('dismiss', 'primary', 'secondary', 'accept_terms')),
  app_version TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (popup_id, user_id, action)
);

CREATE INDEX IF NOT EXISTS idx_popup_acks_user
  ON popup_acknowledgements (user_id, popup_id);

COMMENT ON TABLE popups IS
  'Admin-managed in-app modals: force update, promo, terms, navigation prompts, custom.';
