-- v9: chat unread helpers + automated opener messages
ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS is_automated BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;

COMMENT ON COLUMN chat_messages.is_automated IS
  'True for server-generated openers (connection approved, etc.). Still a real message for unread/list.';

COMMENT ON COLUMN chat_messages.delivered_at IS
  'When the recipient device acknowledged delivery. Used for double grey ticks.';

CREATE INDEX IF NOT EXISTS idx_chat_messages_unread
  ON chat_messages (thread_id, sender_id)
  WHERE read_at IS NULL;
