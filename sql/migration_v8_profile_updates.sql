-- v8: profile photo cooldown + pending phone change for verified users
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_picture_updated_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_phone TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_phone_requested_at TIMESTAMPTZ;

-- Optional audit table for admin review of phone change requests
CREATE TABLE IF NOT EXISTS phone_change_requests (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  old_phone   TEXT NOT NULL,
  new_phone   TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | APPROVED | REJECTED
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_phone_change_requests_user
  ON phone_change_requests (user_id, status);
