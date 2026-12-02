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
