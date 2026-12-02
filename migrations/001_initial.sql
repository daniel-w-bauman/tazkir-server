CREATE TABLE devices (
  id uuid PRIMARY KEY,
  secret_hash text NOT NULL,
  time_zone text NOT NULL,
  apns_environment text NOT NULL CHECK (apns_environment IN ('sandbox', 'production')),
  app_version text NOT NULL,
  push_to_start_token text,
  token_updated_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE reminders (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  title text NOT NULL,
  local_date_time timestamp without time zone NOT NULL,
  time_zone text NOT NULL,
  recurrence_type text NOT NULL CHECK (recurrence_type IN ('none', 'daily', 'weekly', 'everyNDays')),
  recurrence_n integer,
  is_active boolean NOT NULL,
  bundled_id text NOT NULL,
  style text NOT NULL,
  emoji jsonb NOT NULL DEFAULT '[]'::jsonb,
  lead_minutes integer NOT NULL DEFAULT 0 CHECK (lead_minutes BETWEEN 0 AND 480),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CHECK ((recurrence_type = 'everyNDays' AND recurrence_n IS NOT NULL AND recurrence_n BETWEEN 1 AND 365)
    OR (recurrence_type <> 'everyNDays' AND recurrence_n IS NULL))
);
CREATE INDEX reminders_device_id_idx ON reminders(device_id);

CREATE TABLE occurrences (
  id uuid PRIMARY KEY,
  reminder_id uuid NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  due_at timestamptz NOT NULL,
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('scheduled', 'started', 'alerted', 'ended')),
  end_reason text CHECK (end_reason IN ('done', 'timeout', 'failed', 'cancelled', 'missed')),
  activity_id text,
  update_token text,
  last_timestamp bigint NOT NULL DEFAULT 0,
  claimed_action text,
  claim_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX occurrences_active_due_uidx ON occurrences (reminder_id, due_at) WHERE state <> 'ended';
CREATE INDEX occurrences_action_idx ON occurrences (start_at, due_at, end_at)
  WHERE state IN ('scheduled', 'started', 'alerted');
CREATE INDEX occurrences_claim_idx ON occurrences (claim_until)
  WHERE claimed_action IS NOT NULL;

CREATE TABLE push_log (
  id bigserial PRIMARY KEY,
  occurrence_id uuid REFERENCES occurrences(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('start', 'due', 'end')),
  apns_id text,
  status text NOT NULL,
  reason text,
  attempt integer NOT NULL DEFAULT 1,
  sent_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX push_log_occurrence_idx ON push_log (occurrence_id, sent_at DESC);
