-- EstatePal v6 — Marketplace rules: OTHER category, connection lock, lifecycle, chat window
-- Safe additive migration for production

-- 1. OTHER category (Land & Sugarcane remain primary in the app UI)
ALTER TABLE listings DROP CONSTRAINT IF EXISTS listings_category_check;
ALTER TABLE listings ADD CONSTRAINT listings_category_check
  CHECK (category IN ('LAND', 'SUGARCANE_PLANTATION', 'OTHER'));

-- Acreage can be optional for OTHER (store 0 when not applicable)
-- No column change needed; service accepts 0 / null semantics for OTHER

-- 2. Feed lock when a buyer pays to connect
ALTER TABLE listings ADD COLUMN IF NOT EXISTS feed_locked_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS feed_locked_by_connection_id UUID REFERENCES connections(id) ON DELETE SET NULL;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS active_connection_id UUID REFERENCES connections(id) ON DELETE SET NULL;

-- 3. 30-day lifecycle tracking
ALTER TABLE listings ADD COLUMN IF NOT EXISTS renewed_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS still_available_requested_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS lifecycle_reminder_15_sent_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS lifecycle_reminder_20_sent_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS lifecycle_reminder_25_sent_at TIMESTAMPTZ;
ALTER TABLE listings ADD COLUMN IF NOT EXISTS owner_edit_unlocked_by_admin BOOLEAN NOT NULL DEFAULT false;

-- Status: add IN_DEAL (hidden from feed after paid connect), PENDING_REAPPROVAL
ALTER TABLE listings DROP CONSTRAINT IF EXISTS listings_status_check;
ALTER TABLE listings ADD CONSTRAINT listings_status_check
  CHECK (status IN (
    'DRAFT','AWAITING_PAYMENT','PROOF_SUBMITTED','UNDER_REVIEW',
    'PUBLISHED','IN_DEAL','PENDING_REAPPROVAL',
    'EXPIRED','SOLD','LEASED','REJECTED','UNAVAILABLE'
  ));

CREATE INDEX IF NOT EXISTS idx_listings_feed_locked ON listings (feed_locked_at) WHERE feed_locked_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_listings_expires ON listings (expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_listings_status_pub ON listings (status, published_at DESC);

-- 4. Connection: 6h check-in + 7-day chat window + FAILED state
ALTER TABLE connections DROP CONSTRAINT IF EXISTS connections_status_check;
ALTER TABLE connections ADD CONSTRAINT connections_status_check
  CHECK (status IN (
    'AWAITING_PAYMENT','PROOF_SUBMITTED','UNLOCKED','FAILED','REJECTED','EXPIRED'
  ));

ALTER TABLE connections ADD COLUMN IF NOT EXISTS unlocked_at TIMESTAMPTZ;
ALTER TABLE connections ADD COLUMN IF NOT EXISTS feed_lock_reminded_at TIMESTAMPTZ;
ALTER TABLE connections ADD COLUMN IF NOT EXISTS chat_expires_at TIMESTAMPTZ;
ALTER TABLE connections ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;
ALTER TABLE connections ADD COLUMN IF NOT EXISTS failed_by UUID REFERENCES users(id);
ALTER TABLE connections ADD COLUMN IF NOT EXISTS fail_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_connections_unlocked ON connections (unlocked_at) WHERE status = 'UNLOCKED';
CREATE INDEX IF NOT EXISTS idx_connections_chat_expires ON connections (chat_expires_at) WHERE chat_expires_at IS NOT NULL;

-- 5. Chat threads: respect connection chat window
ALTER TABLE chat_threads ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

-- 6. Jobs / cron audit (optional log)
CREATE TABLE IF NOT EXISTS job_runs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_name    TEXT NOT NULL,
  started_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ,
  ok          BOOLEAN,
  summary     JSONB NOT NULL DEFAULT '{}'::jsonb
);

COMMENT ON COLUMN listings.feed_locked_at IS 'Set when a buyer payment unlocks a connection; listing leaves public feed.';
COMMENT ON COLUMN connections.chat_expires_at IS '7 days after unlock; chat stays open until then unless sold/admin closes.';
COMMENT ON COLUMN connections.unlocked_at IS 'When payment was verified and feed lock started (6h owner check-in from this time).';
