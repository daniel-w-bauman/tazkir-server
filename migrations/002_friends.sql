-- Friends mode (friends-plan.md in the app repo). Additive only: older app
-- versions never touch these tables/columns, and existing rows stay valid.

-- Regular (alert) APNs device token, distinct from the Live Activity
-- push-to-start token. Only newer apps send one.
ALTER TABLE devices
  ADD COLUMN apns_token text,
  ADD COLUMN apns_token_updated_at timestamptz;

-- One user (username) per device.
CREATE TABLE users (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL UNIQUE REFERENCES devices(id) ON DELETE CASCADE,
  -- Stored lowercase; the API normalizes before writing or looking up.
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_.]{3,20}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One row per pair (either direction). Declining, cancelling and unfriending
-- delete the row, so the pair can start over later.
CREATE TABLE friendships (
  id uuid PRIMARY KEY,
  requester_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'accepted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz,
  CHECK (requester_id <> addressee_id)
);
CREATE UNIQUE INDEX friendships_pair_uidx
  ON friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
CREATE INDEX friendships_requester_idx ON friendships (requester_id);
CREATE INDEX friendships_addressee_idx ON friendships (addressee_id);

-- Reminders a friend sent: owned by the recipient's device like any other
-- reminder. NULL sender = the device's own reminder (every existing row).
ALTER TABLE reminders
  ADD COLUMN sender_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  -- Display snapshot; survives the sender renaming or being deleted.
  ADD COLUMN sender_username text,
  -- When the recipient's app pulled it from the inbox.
  ADD COLUMN received_at timestamptz,
  -- For the per-pair daily send limit.
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX reminders_inbox_idx ON reminders (device_id)
  WHERE sender_username IS NOT NULL AND received_at IS NULL AND deleted_at IS NULL;
CREATE INDEX reminders_sender_idx ON reminders (sender_user_id, created_at)
  WHERE sender_user_id IS NOT NULL;

CREATE TABLE parades (
  id uuid PRIMARY KEY,
  sender_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji jsonb NOT NULL,
  delivery text NOT NULL CHECK (delivery IN ('liveactivity', 'alert', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX parades_rate_idx ON parades (sender_user_id, recipient_user_id, created_at DESC);

-- push_log also records parade and alert pushes (occurrence_id NULL).
ALTER TABLE push_log DROP CONSTRAINT push_log_kind_check;
ALTER TABLE push_log ADD CONSTRAINT push_log_kind_check
  CHECK (kind IN ('start', 'due', 'end', 'parade', 'alert'));
