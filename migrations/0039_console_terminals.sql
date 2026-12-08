-- Contract v3.59: up to 3 lane console terminals per lane. The consoles row becomes (lane, terminal); every existing
-- row is terminal 1 with all its columns (a held turn survives). Messages and archives get a terminal, 1 for all
-- existing rows. Event messages and event wakes stay on terminal 1 only.
DROP TRIGGER console_events;

CREATE TABLE consoles_new (
  lane              TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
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
  PRIMARY KEY (lane, terminal)
);
INSERT INTO consoles_new (lane, terminal, state, session_id, reset_at, resets, status, consumed_seq, owner_waiting_at, first_event_at,
  last_event_at, events_waiting, turn_id, turn_kind, turn_device_id, turn_token_hash, turn_claimed_at, turn_expires_at, turn_resets,
  updated_at, urgent_waiting_at)
SELECT lane, 1, state, session_id, reset_at, resets, status, consumed_seq, owner_waiting_at, first_event_at,
  last_event_at, events_waiting, turn_id, turn_kind, turn_device_id, turn_token_hash, turn_claimed_at, turn_expires_at, turn_resets,
  updated_at, urgent_waiting_at
FROM consoles ORDER BY rowid;
DROP TABLE consoles;
ALTER TABLE consoles_new RENAME TO consoles;

-- Closed terminals stay as rows (their ids are never reused); the every-2-s pending poll reads only the open ones.
CREATE INDEX consoles_open ON consoles (lane, terminal) WHERE closed_at IS NULL;

ALTER TABLE console_messages ADD COLUMN terminal INTEGER NOT NULL DEFAULT 1;
CREATE INDEX console_messages_terminal ON console_messages (lane, terminal, seq);
ALTER TABLE console_archives ADD COLUMN terminal INTEGER NOT NULL DEFAULT 1;

-- The 0014 trigger, with the consoles update and its subquery scoped to terminal 1.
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
