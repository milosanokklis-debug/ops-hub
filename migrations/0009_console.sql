-- Contract v3.16: one lane console per lane. Additive only: the deployed Worker keeps working.
CREATE TABLE consoles (
  lane              TEXT PRIMARY KEY CHECK (lane IN ('personal', 'work')),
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
  updated_at        TEXT
);
INSERT INTO consoles (lane) VALUES ('personal'), ('work');

CREATE TABLE console_messages (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  role        TEXT NOT NULL CHECK (role IN ('owner', 'console', 'event', 'system')),
  kind        TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'status', 'error', 'event')),
  body        TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
  created_at  TEXT NOT NULL,
  -- The turn a device message belongs to, and the device's own id for it (dedupe of a retried batch).
  turn_id     TEXT,
  client_id   TEXT
);
CREATE INDEX console_messages_lane ON console_messages (lane, seq);
CREATE UNIQUE INDEX console_messages_client ON console_messages (turn_id, client_id) WHERE client_id IS NOT NULL;

-- Event injection: a lane job's state change, question or flag becomes an event message of that lane's console.
-- Console actions (actor console:<lane>) are skipped so the console never wakes itself.
CREATE TRIGGER console_events AFTER INSERT ON events
WHEN NEW.actor NOT LIKE 'console:%' AND NEW.type IN (
  'job.created', 'job.submitted', 'job.claimed', 'job.qualifying', 'job.qualified', 'job.approved', 'job.rejected',
  'job.running', 'job.reported', 'job.done', 'job.failed', 'job.cancelled', 'job.lease_expired',
  'question.asked', 'flag.set')
BEGIN
  INSERT INTO console_messages (lane, role, kind, body, created_at)
  SELECT j.lane, 'event', 'event',
    json_object('type', NEW.type, 'job_id', j.id, 'repo', j.repo, 'title', substr(j.title, 1, 300), 'state', j.state,
      'actor', NEW.actor, 'data', json(NEW.data),
      'text', CASE NEW.type
        WHEN 'question.asked' THEN (SELECT substr(text, 1, 2000) FROM questions WHERE id = NEW.subject_id)
        WHEN 'flag.set' THEN (SELECT substr(reason, 1, 2000) FROM job_flags WHERE id = NEW.subject_id)
      END),
    NEW.at
  FROM jobs j
  WHERE j.id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END;
  UPDATE consoles SET first_event_at = COALESCE(first_event_at, NEW.at), last_event_at = MAX(COALESCE(last_event_at, ''), NEW.at), events_waiting = events_waiting + 1
  WHERE lane = (SELECT lane FROM jobs WHERE id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END);
END;
