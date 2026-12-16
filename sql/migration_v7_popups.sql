-- EstatePal migration v7: Admin-controlled in-app pop-ups / announcements
-- Safe, additive only. Run via:
--   npm run migrate -- v7
-- or paste into Supabase SQL Editor.

-- ─── Pop-ups table ───────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS popups (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  preset_type               TEXT NOT NULL DEFAULT 'custom'
    CHECK (preset_type IN (
      'app_update',
      'in_app_navigation',
      'terms_policy',
      'promo_campaign',
      'custom'
    )),
  title                     TEXT NOT NULL,
  body                      TEXT NOT NULL,
  image_url                 TEXT,
  learn_more_text           TEXT,
  learn_more_url            TEXT,
  primary_button_text       TEXT NOT NULL DEFAULT 'OK',
  primary_action_type       TEXT NOT NULL DEFAULT 'dismiss_only'
    CHECK (primary_action_type IN (
      'in_app_route',
      'external_url',
      'play_store_update',
      'dismiss_only'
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
      'once_per_user',
      'once_per_version',
      'every_open_until_dismissed'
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

-- Optional server-side acknowledgement log (terms acceptance, analytics).
-- Client still owns once_per_user / once_per_version via AsyncStorage;
-- this table is for admin visibility and durable terms acceptance.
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
COMMENT ON COLUMN popups.min_required_version IS
  'Semantic version; if installedVersion < this value the pop-up is treated as forced update.';
COMMENT ON COLUMN popups.latest_version IS
  'Semantic version; optional update when min_required_version <= installed < latest.';
COMMENT ON COLUMN popups.frequency IS
  'Client-side display frequency. Server returns candidate; client filters via AsyncStorage.';
COMMENT ON COLUMN popups.priority IS
  'Higher value wins when multiple active pop-ups match. Blocking pop-ups still preferred.';
