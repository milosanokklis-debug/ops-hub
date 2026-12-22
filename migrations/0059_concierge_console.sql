-- Contract v3.92: the Concierge has a console of its own, so the three console tables take the key 'concierge' next to
-- the lanes. SQLite cannot change a CHECK: each table is rebuilt with every column, default, other CHECK, index and
-- the trigger copied from the schema after 0058. No other table has an FK to them. Jobs, devices and tasks keep their
-- three lanes.
DROP TRIGGER console_events;
CREATE TABLE console_messages_seq_old AS SELECT rowid AS pos, seq FROM sqlite_sequence WHERE name = 'console_messages';

CREATE TABLE consoles_new (
  lane              TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub', 'concierge')),
  terminal          INTEGER NOT NULL DEFAULT 1 CHECK (terminal >= 1),
  name              TEXT CHECK (name IS NULL OR length(name) <= 40),
  opened_at         TEXT,
  closed_at         TEXT,
  -- Stored: idle, running, stopping or error. queued (and an expired turn's error) are worked out on read.
  state             TEXT NOT NULL DEFAULT 'idle' CHECK (state IN ('idle', 'queued', 'running', 'stopping', 'error')),
  session_id        TEXT,
  reset_at          TEXT,
  -- Counts resets, so a turn claimed before a reset never writes its session back.
  resets            INTEGER NOT NULL DEFAULT 0,
  status            TEXT,
  -- Messages up to this seq have been handed to a turn (or dropped by stop).
  consumed_seq      INTEGER NOT NULL DEFAULT 0,
  owner_waiting_at  TEXT,
  first_event_at    TEXT,
  last_event_at     TEXT,
  events_waiting    INTEGER NOT NULL DEFAULT 0,
  turn_id           TEXT,
  turn_kind         TEXT CHECK (turn_kind IN ('owner', 'event')),
  turn_device_id    TEXT,
  -- SHA-256 hex of the turn token; the token itself is never stored.
  turn_token_hash   TEXT,
  turn_claimed_at   TEXT,
  turn_expires_at   TEXT,
  turn_resets       INTEGER,
  updated_at        TEXT,
  urgent_waiting_at TEXT,
  project_id        TEXT,
  PRIMARY KEY (lane, terminal)
);
INSERT INTO consoles_new (lane, terminal, name, opened_at, closed_at, state, session_id, reset_at, resets, status, consumed_seq, owner_waiting_at,
  first_event_at, last_event_at, events_waiting, turn_id, turn_kind, turn_device_id, turn_token_hash, turn_claimed_at,
  turn_expires_at, turn_resets, updated_at, urgent_waiting_at, project_id)
SELECT lane, terminal, name, opened_at, closed_at, state, session_id, reset_at, resets, status, consumed_seq, owner_waiting_at,
  first_event_at, last_event_at, events_waiting, turn_id, turn_kind, turn_device_id, turn_token_hash, turn_claimed_at,
  turn_expires_at, turn_resets, updated_at, urgent_waiting_at, project_id
FROM consoles ORDER BY rowid;
DROP TABLE consoles;
ALTER TABLE consoles_new RENAME TO consoles;
CREATE UNIQUE INDEX consoles_project ON consoles (project_id) WHERE project_id IS NOT NULL;
CREATE INDEX consoles_lane_open ON consoles (lane, terminal) WHERE closed_at IS NULL AND project_id IS NULL;
CREATE INDEX consoles_project_busy ON consoles (lane, terminal)
  WHERE closed_at IS NULL AND project_id IS NOT NULL AND (owner_waiting_at IS NOT NULL OR turn_id IS NOT NULL);
INSERT INTO consoles (lane) VALUES ('concierge');

CREATE TABLE console_messages_new (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub', 'concierge')),
  role        TEXT NOT NULL CHECK (role IN ('owner', 'console', 'event', 'system')),
  kind        TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'status', 'error', 'event')),
  body        TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
  created_at  TEXT NOT NULL,
  -- The turn a device message belongs to, and the device's own id for it (dedupe of a retried batch).
  turn_id     TEXT,
  client_id   TEXT,
  terminal    INTEGER NOT NULL DEFAULT 1
);
INSERT INTO console_messages_new (seq, lane, role, kind, body, created_at, turn_id, client_id, terminal)
  SELECT seq, lane, role, kind, body, created_at, turn_id, client_id, terminal FROM console_messages ORDER BY seq;
DROP TABLE console_messages;
ALTER TABLE console_messages_new RENAME TO console_messages;
CREATE INDEX console_messages_lane ON console_messages (lane, seq);
CREATE UNIQUE INDEX console_messages_client ON console_messages (turn_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX console_messages_terminal ON console_messages (lane, terminal, seq);
-- A seq is never reused, also when the newest messages were pruned. The counter keeps its old rowid: SQLite scans
-- sqlite_sequence on every AUTOINCREMENT insert (https://www.sqlite.org/autoinc.html), so a later row costs more reads.
DELETE FROM sqlite_sequence WHERE name = 'console_messages';
INSERT INTO sqlite_sequence (rowid, name, seq) SELECT pos, 'console_messages', seq FROM console_messages_seq_old;
DROP TABLE console_messages_seq_old;

CREATE TABLE console_archives_new (
  id          TEXT PRIMARY KEY,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub', 'concierge')),
  session_id  TEXT NOT NULL,
  reason      TEXT NOT NULL CHECK (reason IN ('idle', 'context', 'owner')),
  note        TEXT CHECK (note IS NULL OR length(note) <= 4000),
  from_seq    INTEGER NOT NULL,
  to_seq      INTEGER NOT NULL,
  created_at  TEXT NOT NULL,
  terminal    INTEGER NOT NULL DEFAULT 1
);
INSERT INTO console_archives_new (id, lane, session_id, reason, note, from_seq, to_seq, created_at, terminal)
  SELECT id, lane, session_id, reason, note, from_seq, to_seq, created_at, terminal FROM console_archives ORDER BY rowid;
DROP TABLE console_archives;
ALTER TABLE console_archives_new RENAME TO console_archives;
CREATE INDEX console_archives_lane ON console_archives (lane, created_at);

-- The 0039 trigger, unchanged.
CREATE TRIGGER console_events AFTER INSERT ON events
WHEN NEW.actor NOT LIKE 'console:%' AND NEW.type IN (
  'job.created', 'job.submitted', 'job.claimed', 'job.qualifying', 'job.qualified', 'job.approved', 'job.rejected',
  'job.running', 'job.reported', 'job.done', 'job.failed', 'job.cancelled', 'job.lease_expired',
  'question.asked', 'flag.set')
  AND (NEW.type != 'flag.set' OR json_extract(NEW.data, '$.kind') = 'helpmee')
BEGIN
  INSERT INTO console_messages (lane, role, kind, body, created_at)
  SELECT j.lane, 'event', 'event',
    json_object('type', NEW.type, 'job_id', j.id, 'repo', j.repo, 'title', substr(j.title, 1, 300), 'state', j.state,
      'actor', NEW.actor, 'data', json(NEW.data),
      'text', CASE NEW.type
        WHEN 'question.asked' THEN (SELECT substr(text, 1, 2000) FROM questions WHERE id = NEW.subject_id)
        WHEN 'flag.set' THEN (SELECT substr(reason, 1, 2000) FROM job_flags WHERE id = NEW.subject_id)
      END,
      'urgent', json(CASE WHEN NEW.type IN ('job.qualified', 'job.failed', 'flag.set')
        OR (NEW.type = 'question.asked' AND j.state = 'needs_answers')
        OR j.state = 'dead' OR json_extract(NEW.data, '$.state') = 'dead' THEN 'true' ELSE 'false' END)),
    NEW.at
  FROM jobs j
  WHERE j.id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END;
  UPDATE consoles SET first_event_at = COALESCE(first_event_at, NEW.at), last_event_at = MAX(COALESCE(last_event_at, ''), NEW.at), events_waiting = events_waiting + 1,
    urgent_waiting_at = (SELECT MIN(created_at) FROM console_messages
      WHERE lane = consoles.lane AND terminal = 1 AND seq > consoles.consumed_seq AND role = 'event' AND json_extract(body, '$.urgent'))
  WHERE terminal = 1 AND lane = (SELECT lane FROM jobs WHERE id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END);
END;
