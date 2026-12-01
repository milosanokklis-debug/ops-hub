-- Contract v3.25: a PLAN job's chat between the owner and its Qualifier. Additive only.
-- chat_read_seq: owner messages up to this seq were handed to the Qualifier. chat_device_id: the device that last
-- claimed the job's qualifying stage; it may append to the chat until the next claim.
ALTER TABLE jobs ADD COLUMN chat_read_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN chat_device_id TEXT;

CREATE TABLE job_messages (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('owner', 'qualifier', 'system')),
  kind        TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'status', 'error')),
  body        TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
  actor       TEXT,
  created_at  TEXT NOT NULL,
  -- The device that appended a Qualifier message, and its own id for it (dedupe of a retried batch).
  run_id      TEXT,
  client_id   TEXT
);
CREATE INDEX job_messages_job ON job_messages (job_id, seq);
CREATE UNIQUE INDEX job_messages_client ON job_messages (job_id, run_id, client_id) WHERE client_id IS NOT NULL;
