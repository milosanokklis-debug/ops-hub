-- Contract v3.88: notification kinds console and helpmee, and a nullable link (the page a tap opens). SQLite cannot
-- change a CHECK, so notifications is rebuilt. Dropping a referenced parent counts as deleting its rows even with
-- deferred FKs (see 0024), so its one FK child, notification_items, is moved aside and rebuilt too.
PRAGMA defer_foreign_keys = true;

CREATE TABLE notifications_old AS SELECT * FROM notifications ORDER BY rowid;
CREATE TABLE notification_items_old AS SELECT * FROM notification_items ORDER BY rowid;
DROP TABLE notification_items;
DROP TABLE notifications;

CREATE TABLE notifications (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('summary', 'progress', 'checkin', 'warning', 'proposal', 'offline', 'dead', 'console', 'helpmee')),
  dedupe_key  TEXT NOT NULL UNIQUE,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  actions     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(actions)),
  state       TEXT NOT NULL CHECK (state IN ('queued', 'held', 'sent', 'failed')),
  hold_until  TEXT,
  created_at  TEXT NOT NULL,
  sent_at     TEXT,
  last_error  TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  link        TEXT
);
INSERT INTO notifications (id, kind, dedupe_key, title, body, actions, state, hold_until, created_at, sent_at, last_error, attempts)
  SELECT id, kind, dedupe_key, title, body, actions, state, hold_until, created_at, sent_at, last_error, attempts FROM notifications_old ORDER BY rowid;
DROP TABLE notifications_old;
CREATE INDEX notifications_state ON notifications (state, created_at);
CREATE INDEX notifications_created ON notifications (created_at);

CREATE TABLE notification_items (
  notification_id  TEXT NOT NULL REFERENCES notifications(id),
  task_id          TEXT NOT NULL REFERENCES tasks(id),
  title            TEXT NOT NULL,
  answer           TEXT,
  answered_at      TEXT,
  rolled_at        TEXT,
  PRIMARY KEY (notification_id, task_id)
);
INSERT INTO notification_items SELECT * FROM notification_items_old ORDER BY rowid;
DROP TABLE notification_items_old;
CREATE INDEX notification_items_task ON notification_items (task_id);
