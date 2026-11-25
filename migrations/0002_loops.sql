-- ops-hub schema v2 (Shared contract v2): settings, usage flag, push tokens, schedule, progress, proposals,
-- the notification outbox, one-tap link uses, GitHub deliveries and once-only loop runs.

-- Small key/value rows: 'settings' (JSON object of the overrides), 'schedule_synced_at'.
CREATE TABLE kv (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);

CREATE TABLE usage_state (
  lane        TEXT PRIMARY KEY CHECK (lane IN ('personal', 'work')),
  state       TEXT NOT NULL CHECK (state IN ('ok', 'near_limit')),
  set_at      TEXT NOT NULL,
  expires_at  TEXT,
  set_by      TEXT NOT NULL
);

CREATE TABLE push_tokens (
  id          TEXT PRIMARY KEY,
  token       TEXT NOT NULL UNIQUE,
  platform    TEXT NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  name        TEXT,
  created_at  TEXT NOT NULL,
  actor       TEXT NOT NULL
);

-- Last POST /tasks/upsert call per source, no-op calls included (v2.5).
CREATE TABLE intake_seen (
  source        TEXT PRIMARY KEY,
  last_seen_at  TEXT NOT NULL
);

CREATE TABLE blocks (
  id          TEXT PRIMARY KEY,
  start_at    TEXT NOT NULL,
  end_at      TEXT NOT NULL,
  title       TEXT NOT NULL,
  task_ids    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(task_ids)),
  job_id      TEXT,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  checked_at  TEXT
);
CREATE INDEX blocks_start ON blocks (start_at);
CREATE INDEX blocks_end ON blocks (end_at);

CREATE TABLE calendar_events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  start_at  TEXT NOT NULL,
  end_at    TEXT NOT NULL,
  title     TEXT NOT NULL
);
CREATE INDEX calendar_events_start ON calendar_events (start_at);

CREATE TABLE progress (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT NOT NULL REFERENCES tasks(id),
  at            TEXT NOT NULL,
  answer        TEXT NOT NULL CHECK (answer IN ('done', 'partly', 'not_started')),
  minutes_left  INTEGER,
  actor         TEXT NOT NULL
);
CREATE INDEX progress_task ON progress (task_id, at);

CREATE TABLE proposals (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('add', 'move', 'delete', 'other')),
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected')),
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  decided_at  TEXT,
  decided_by  TEXT
);
CREATE INDEX proposals_state ON proposals (state, created_at);

-- The hub's outbox. dedupe_key makes every loop fire once.
CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('summary', 'progress', 'checkin', 'warning', 'proposal', 'offline', 'dead')),
  dedupe_key  TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  actions     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(actions)),
  state       TEXT NOT NULL CHECK (state IN ('queued', 'held', 'sent', 'failed')),
  hold_until  TEXT,
  created_at  TEXT NOT NULL,
  sent_at     TEXT,
  last_error  TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX notifications_state ON notifications (state, created_at);
CREATE INDEX notifications_created ON notifications (created_at);

-- One row per task listed in a progress or check-in notification.
CREATE TABLE notification_items (
  notification_id  TEXT NOT NULL REFERENCES notifications(id),
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  title            TEXT NOT NULL,
  answer           TEXT,
  answered_at      TEXT,
  rolled_at        TEXT,
  PRIMARY KEY (notification_id, task_id)
);
CREATE INDEX notification_items_task ON notification_items (task_id);

-- One-tap links already applied (SHA-256 of the token), so a repeat changes nothing.
CREATE TABLE link_uses (
  token_hash  TEXT PRIMARY KEY,
  at          TEXT NOT NULL
);

CREATE TABLE webhook_deliveries (
  id            TEXT PRIMARY KEY,
  event         TEXT NOT NULL,
  payload       TEXT NOT NULL,
  received_at   TEXT NOT NULL,
  processed_at  TEXT,
  result        TEXT
);
CREATE INDEX webhook_deliveries_open ON webhook_deliveries (processed_at, received_at);

-- Once-only loop runs (summary:<date>, checkin:<date>, backup:<date>).
CREATE TABLE runs (
  key  TEXT PRIMARY KEY,
  at   TEXT NOT NULL
);
