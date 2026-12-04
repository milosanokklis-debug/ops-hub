-- Contract v3.38: a third lane, hub. SQLite cannot change a CHECK, so the 13 tables with a lane CHECK are rebuilt
-- with lane IN ('personal', 'work', 'hub'); every column, default, other CHECK, index, FK and trigger is copied from
-- the schema after 0023. Dropping a referenced parent counts as deleting its rows even with deferred FKs (see 0004),
-- so every FK child of devices, tasks, jobs and projects is moved aside and rebuilt too: all tables are copied out,
-- dropped children first, created again parents first and filled back in rowid order. No rename, so no trigger is
-- checked against a missing table. AUTOINCREMENT counters are restored, so a seq or id is never reused.
PRAGMA defer_foreign_keys = true;

CREATE TABLE seq_old AS SELECT name, seq FROM sqlite_sequence;
DROP TRIGGER console_events;

CREATE TABLE devices_old AS SELECT * FROM devices ORDER BY rowid;
CREATE TABLE tasks_old AS SELECT * FROM tasks ORDER BY rowid;
CREATE TABLE jobs_old AS SELECT * FROM jobs ORDER BY rowid;
CREATE TABLE projects_old AS SELECT * FROM projects ORDER BY rowid;
CREATE TABLE usage_state_old AS SELECT * FROM usage_state ORDER BY rowid;
CREATE TABLE blocks_old AS SELECT * FROM blocks ORDER BY rowid;
CREATE TABLE proposals_old AS SELECT * FROM proposals ORDER BY rowid;
CREATE TABLE consoles_old AS SELECT * FROM consoles ORDER BY rowid;
CREATE TABLE console_messages_old AS SELECT * FROM console_messages ORDER BY rowid;
CREATE TABLE device_usage_old AS SELECT * FROM device_usage ORDER BY rowid;
CREATE TABLE agent_runs_old AS SELECT * FROM agent_runs ORDER BY rowid;
CREATE TABLE job_prs_old AS SELECT * FROM job_prs ORDER BY rowid;
CREATE TABLE console_archives_old AS SELECT * FROM console_archives ORDER BY rowid;
CREATE TABLE heartbeats_old AS SELECT * FROM heartbeats ORDER BY rowid;
CREATE TABLE commands_old AS SELECT * FROM commands ORDER BY rowid;
CREATE TABLE device_updates_old AS SELECT * FROM device_updates ORDER BY rowid;
CREATE TABLE progress_old AS SELECT * FROM progress ORDER BY rowid;
CREATE TABLE notification_items_old AS SELECT * FROM notification_items ORDER BY rowid;
CREATE TABLE questions_old AS SELECT * FROM questions ORDER BY rowid;
CREATE TABLE job_progress_old AS SELECT * FROM job_progress ORDER BY rowid;
CREATE TABLE job_flags_old AS SELECT * FROM job_flags ORDER BY rowid;
CREATE TABLE project_sections_old AS SELECT * FROM project_sections ORDER BY rowid;
CREATE TABLE project_changes_old AS SELECT * FROM project_changes ORDER BY rowid;

DROP TABLE project_changes;
DROP TABLE project_sections;
DROP TABLE job_flags;
DROP TABLE job_progress;
DROP TABLE questions;
DROP TABLE notification_items;
DROP TABLE progress;
DROP TABLE device_updates;
DROP TABLE commands;
DROP TABLE heartbeats;
DROP TABLE console_archives;
DROP TABLE job_prs;
DROP TABLE agent_runs;
DROP TABLE device_usage;
DROP TABLE console_messages;
DROP TABLE consoles;
DROP TABLE proposals;
DROP TABLE blocks;
DROP TABLE usage_state;
DROP TABLE projects;
DROP TABLE jobs;
DROP TABLE tasks;
DROP TABLE devices;

CREATE TABLE devices (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  public_key  TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
INSERT INTO devices SELECT * FROM devices_old ORDER BY rowid;
DROP TABLE devices_old;

CREATE TABLE tasks (
  id            TEXT PRIMARY KEY,
  source        TEXT NOT NULL CHECK (source IN ('canvas', 'gmail', 'scholarship', 'manual')),
  source_id     TEXT NOT NULL,
  lane          TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  kind          TEXT NOT NULL CHECK (kind IN ('homework', 'email', 'application', 'personal')),
  title         TEXT NOT NULL,
  url           TEXT,
  due_at        TEXT,
  estimate_min  INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('open', 'in_progress', 'done', 'dropped')),
  important     INTEGER NOT NULL CHECK (important IN (0, 1)),
  meta          TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(meta)),
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  wtoken        TEXT
);
INSERT INTO tasks SELECT * FROM tasks_old ORDER BY rowid;
DROP TABLE tasks_old;
CREATE INDEX tasks_lane_status ON tasks (lane, status);
CREATE UNIQUE INDEX tasks_source_source_id ON tasks (source, source_id);
CREATE INDEX tasks_status_due ON tasks (status, due_at);
CREATE INDEX tasks_wtoken ON tasks (wtoken);

CREATE TABLE jobs (
  id                TEXT PRIMARY KEY,
  lane              TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  repo              TEXT NOT NULL,
  path              TEXT NOT NULL,
  title             TEXT NOT NULL,
  prompt            TEXT NOT NULL,
  idempotency_key   TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN (
                      'ready', 'claimed', 'questions', 'running',
                      'draft', 'qualifying', 'needs_answers', 'awaiting_approval', 'approved', 'building',
                      'review', 'done', 'failed', 'dead')),
  lease_expires_at  TEXT,
  attempts          INTEGER NOT NULL DEFAULT 0,
  pr_url            TEXT,
  note              TEXT,
  claimed_by        TEXT,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  wtoken            TEXT,
  flow              TEXT NOT NULL DEFAULT 'v1' CHECK (flow IN ('v1', 'v3')),
  handoff           TEXT,
  brief             TEXT,
  agent             TEXT,
  tier              TEXT CHECK (tier IS NULL OR tier IN ('opus', 'sonnet')),
  reasoning         TEXT,
  decision_note     TEXT,
  session_ref       TEXT,
  branch            TEXT,
  last_activity_at  TEXT,
  related_repos     TEXT,
  pr_urls           TEXT,
  created_by        TEXT,
  mode              TEXT,
  drive             TEXT NOT NULL DEFAULT 'auto' CHECK (drive IN ('plan', 'auto')),
  merge_allowed_at  TEXT,
  merge_allowed_by  TEXT,
  chat_read_seq     INTEGER NOT NULL DEFAULT 0,
  chat_device_id    TEXT,
  project_id        TEXT,
  section_key       TEXT,
  project_role      TEXT CHECK (project_role IN ('plan', 'section', 'change')),
  estimate          TEXT
);
INSERT INTO jobs SELECT * FROM jobs_old ORDER BY rowid;
DROP TABLE jobs_old;
CREATE UNIQUE INDEX jobs_idempotency_key ON jobs (idempotency_key);
CREATE INDEX jobs_lane_state_created ON jobs (lane, state, created_at);
CREATE INDEX jobs_open ON jobs (lane, created_at, id) WHERE state NOT IN ('done', 'failed', 'dead');
CREATE INDEX jobs_project ON jobs (project_id);
CREATE INDEX jobs_repo_path_state ON jobs (repo, path, state);
CREATE INDEX jobs_state_updated ON jobs (state, updated_at);
CREATE INDEX jobs_wtoken ON jobs (wtoken);

CREATE TABLE projects (
  id               TEXT PRIMARY KEY,
  lane             TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  title            TEXT NOT NULL,
  proposal         TEXT NOT NULL,
  doc              TEXT NOT NULL DEFAULT '',
  doc_version      INTEGER NOT NULL DEFAULT 0,
  drive            TEXT NOT NULL DEFAULT 'plan' CHECK (drive IN ('plan', 'auto')),
  state            TEXT NOT NULL DEFAULT 'planning' CHECK (state IN ('planning', 'active', 'paused', 'done', 'archived')),
  repos            TEXT NOT NULL CHECK (json_valid(repos) AND json_type(repos) = 'array'),
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  wtoken           TEXT
);
INSERT INTO projects SELECT * FROM projects_old ORDER BY rowid;
DROP TABLE projects_old;
CREATE INDEX projects_lane_updated ON projects (lane, updated_at);
CREATE INDEX projects_state ON projects (state);
CREATE INDEX projects_wtoken ON projects (wtoken);

CREATE TABLE usage_state (
  lane        TEXT PRIMARY KEY CHECK (lane IN ('personal', 'work', 'hub')),
  state       TEXT NOT NULL CHECK (state IN ('ok', 'near_limit')),
  set_at      TEXT NOT NULL,
  expires_at  TEXT,
  set_by          TEXT NOT NULL,
  hit_emailed_at  TEXT
);
INSERT INTO usage_state SELECT * FROM usage_state_old ORDER BY rowid;
DROP TABLE usage_state_old;

CREATE TABLE blocks (
  id          TEXT PRIMARY KEY,
  start_at    TEXT NOT NULL,
  end_at      TEXT NOT NULL,
  title       TEXT NOT NULL,
  task_ids    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(task_ids)),
  job_id      TEXT,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  checked_at  TEXT
);
INSERT INTO blocks SELECT * FROM blocks_old ORDER BY rowid;
DROP TABLE blocks_old;
CREATE INDEX blocks_end ON blocks (end_at);
CREATE INDEX blocks_start ON blocks (start_at);

CREATE TABLE proposals (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('add', 'move', 'delete', 'other')),
  title       TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'rejected')),
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  decided_at  TEXT,
  decided_by  TEXT,
  lane        TEXT NOT NULL DEFAULT 'personal' CHECK (lane IN ('personal', 'work', 'hub'))
);
INSERT INTO proposals SELECT * FROM proposals_old ORDER BY rowid;
DROP TABLE proposals_old;
CREATE INDEX proposals_lane ON proposals (lane, state, created_at);
CREATE INDEX proposals_state ON proposals (state, created_at);

CREATE TABLE consoles (
  lane              TEXT PRIMARY KEY CHECK (lane IN ('personal', 'work', 'hub')),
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
  urgent_waiting_at TEXT
);
INSERT INTO consoles SELECT * FROM consoles_old ORDER BY rowid;
DROP TABLE consoles_old;

CREATE TABLE console_messages (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  role        TEXT NOT NULL CHECK (role IN ('owner', 'console', 'event', 'system')),
  kind        TEXT NOT NULL CHECK (kind IN ('text', 'tool', 'status', 'error', 'event')),
  body        TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
  created_at  TEXT NOT NULL,
  -- The turn a device message belongs to, and the device's own id for it (dedupe of a retried batch).
  turn_id     TEXT,
  client_id   TEXT
);
INSERT INTO console_messages SELECT * FROM console_messages_old ORDER BY rowid;
DROP TABLE console_messages_old;
CREATE UNIQUE INDEX console_messages_client ON console_messages (turn_id, client_id) WHERE client_id IS NOT NULL;
CREATE INDEX console_messages_lane ON console_messages (lane, seq);

CREATE TABLE device_usage (
  device_id    TEXT PRIMARY KEY REFERENCES devices(id),
  lane         TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  windows      TEXT NOT NULL CHECK (json_valid(windows) AND json_type(windows) = 'object'),
  source       TEXT NOT NULL CHECK (source IN ('stream', 'statusline')),
  observed_at  TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
INSERT INTO device_usage SELECT * FROM device_usage_old ORDER BY rowid;
DROP TABLE device_usage_old;

CREATE TABLE agent_runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id           TEXT NOT NULL REFERENCES devices(id),
  lane                TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  run_key             TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('qualifier', 'builder', 'steven', 'devops', 'console')),
  job_id              TEXT,
  repo                TEXT,
  started_at          TEXT NOT NULL,
  ended_at            TEXT,
  outcome             TEXT CHECK (outcome IN ('done', 'error', 'killed', 'unknown')),
  model               TEXT,
  input_tokens        INTEGER,
  output_tokens       INTEGER,
  cache_read_tokens   INTEGER,
  cache_write_tokens  INTEGER,
  cost_usd            REAL,
  num_turns           INTEGER,
  duration_ms         INTEGER,
  updated_at          TEXT NOT NULL,
  UNIQUE (device_id, run_key)
);
INSERT INTO agent_runs SELECT * FROM agent_runs_old ORDER BY rowid;
DROP TABLE agent_runs_old;
CREATE INDEX agent_runs_job ON agent_runs (job_id);
CREATE INDEX agent_runs_lane_ended ON agent_runs (lane, ended_at);
CREATE INDEX agent_runs_lane_started ON agent_runs (lane, started_at);
CREATE INDEX agent_runs_started ON agent_runs (started_at);

CREATE TABLE job_prs (
  url        TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL,
  repo       TEXT NOT NULL,
  lane       TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  opened_at  TEXT NOT NULL,
  merged_at  TEXT,
  closed_at  TEXT,
  state      TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed'))
);
INSERT INTO job_prs SELECT * FROM job_prs_old ORDER BY rowid;
DROP TABLE job_prs_old;
CREATE INDEX job_prs_lane_opened ON job_prs (lane, opened_at);

CREATE TABLE console_archives (
  id          TEXT PRIMARY KEY,
  lane        TEXT NOT NULL CHECK (lane IN ('personal', 'work', 'hub')),
  session_id  TEXT NOT NULL,
  reason      TEXT NOT NULL CHECK (reason IN ('idle', 'context', 'owner')),
  note        TEXT CHECK (note IS NULL OR length(note) <= 4000),
  from_seq    INTEGER NOT NULL,
  to_seq      INTEGER NOT NULL,
  created_at  TEXT NOT NULL
);
INSERT INTO console_archives SELECT * FROM console_archives_old ORDER BY rowid;
DROP TABLE console_archives_old;
CREATE INDEX console_archives_lane ON console_archives (lane, created_at);

CREATE TABLE heartbeats (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id     TEXT NOT NULL REFERENCES devices(id),
  at            TEXT NOT NULL,
  running_jobs  TEXT NOT NULL CHECK (json_valid(running_jobs)),
  disk_free_gb  REAL
);
INSERT INTO heartbeats SELECT * FROM heartbeats_old ORDER BY rowid;
DROP TABLE heartbeats_old;
CREATE INDEX heartbeats_device_at ON heartbeats (device_id, at);

CREATE TABLE commands (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL CHECK (kind IN ('update')),
  device_id   TEXT NOT NULL REFERENCES devices (id),
  state       TEXT NOT NULL CHECK (state IN ('pending', 'running', 'done')),
  created_at  TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT,
  result      TEXT
);
INSERT INTO commands SELECT * FROM commands_old ORDER BY rowid;
DROP TABLE commands_old;
CREATE INDEX commands_created ON commands (created_at);
CREATE INDEX commands_device_state ON commands (device_id, state, created_at);
CREATE UNIQUE INDEX commands_one_active ON commands (device_id) WHERE state IN ('pending', 'running');

CREATE TABLE device_updates (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  device_id   TEXT NOT NULL REFERENCES devices (id),
  received_at TEXT NOT NULL,
  result      TEXT NOT NULL
);
INSERT INTO device_updates SELECT * FROM device_updates_old ORDER BY rowid;
DROP TABLE device_updates_old;
CREATE INDEX device_updates_device ON device_updates (device_id, id);

CREATE TABLE progress (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id       TEXT NOT NULL REFERENCES tasks(id),
  at            TEXT NOT NULL,
  answer        TEXT NOT NULL CHECK (answer IN ('done', 'partly', 'not_started')),
  minutes_left  INTEGER,
  actor         TEXT NOT NULL
);
INSERT INTO progress SELECT * FROM progress_old ORDER BY rowid;
DROP TABLE progress_old;
CREATE INDEX progress_task ON progress (task_id, at);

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

CREATE TABLE questions (
  id           TEXT PRIMARY KEY,
  job_id       TEXT NOT NULL REFERENCES jobs(id),
  text         TEXT NOT NULL,
  answer       TEXT,
  asked_at     TEXT NOT NULL,
  answered_at  TEXT,
  wtoken       TEXT,
  audience     TEXT NOT NULL DEFAULT 'owner' CHECK (audience IN ('owner', 'steven')),
  answered_by  TEXT
);
INSERT INTO questions SELECT * FROM questions_old ORDER BY rowid;
DROP TABLE questions_old;
CREATE INDEX questions_job ON questions (job_id);
CREATE INDEX questions_wtoken ON questions (wtoken);

CREATE TABLE job_progress (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id),
  at         TEXT NOT NULL,
  actor      TEXT NOT NULL,
  text       TEXT NOT NULL,
  issue_url  TEXT,
  pr_url     TEXT,
  step       INTEGER,
  of         INTEGER
);
INSERT INTO job_progress SELECT * FROM job_progress_old ORDER BY rowid;
DROP TABLE job_progress_old;
CREATE INDEX job_progress_job ON job_progress (job_id, at);
CREATE TRIGGER job_progress_no_delete BEFORE DELETE ON job_progress BEGIN SELECT RAISE(ABORT, 'progress is append-only'); END;
CREATE TRIGGER job_progress_no_update BEFORE UPDATE ON job_progress BEGIN SELECT RAISE(ABORT, 'progress is append-only'); END;

CREATE TABLE job_flags (
  id          TEXT PRIMARY KEY,
  job_id      TEXT NOT NULL REFERENCES jobs(id),
  kind        TEXT NOT NULL CHECK (kind IN ('stalled', 'question', 'helpmee', 'devops', 'usage')),
  reason      TEXT NOT NULL,
  set_by      TEXT NOT NULL,
  set_at      TEXT NOT NULL,
  cleared_at  TEXT,
  cleared_by  TEXT,
  wtoken      TEXT
);
INSERT INTO job_flags SELECT * FROM job_flags_old ORDER BY rowid;
DROP TABLE job_flags_old;
CREATE UNIQUE INDEX job_flags_active ON job_flags (job_id, kind) WHERE cleared_at IS NULL;
CREATE INDEX job_flags_job ON job_flags (job_id, set_at);
CREATE INDEX job_flags_wtoken ON job_flags (wtoken);

CREATE TABLE project_sections (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id),
  key            TEXT NOT NULL,
  position       INTEGER NOT NULL,
  title          TEXT NOT NULL,
  summary        TEXT NOT NULL,
  repo           TEXT NOT NULL,
  related_repos  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(related_repos) AND json_type(related_repos) = 'array'),
  depends_on     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on) AND json_type(depends_on) = 'array'),
  job_id         TEXT,
  tries          INTEGER NOT NULL DEFAULT 0,
  skipped_at     TEXT,
  logged_state   TEXT CHECK (logged_state IN ('done', 'failed')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (project_id, key)
);
INSERT INTO project_sections SELECT * FROM project_sections_old ORDER BY rowid;
DROP TABLE project_sections_old;

CREATE TABLE project_changes (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  kind         TEXT NOT NULL CHECK (kind IN ('doc', 'plan', 'section', 'job', 'scope', 'note')),
  section_key  TEXT,
  job_id       TEXT,
  text         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
INSERT INTO project_changes SELECT * FROM project_changes_old ORDER BY rowid;
DROP TABLE project_changes_old;
CREATE INDEX project_changes_project ON project_changes (project_id, seq);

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
      WHERE lane = consoles.lane AND seq > consoles.consumed_seq AND role = 'event' AND json_extract(body, '$.urgent'))
  WHERE lane = (SELECT lane FROM jobs WHERE id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END);
END;
UPDATE sqlite_sequence SET seq = (SELECT o.seq FROM seq_old o WHERE o.name = sqlite_sequence.name)
  WHERE name IN (SELECT name FROM seq_old);
INSERT INTO sqlite_sequence (name, seq) SELECT name, seq FROM seq_old WHERE name NOT IN (SELECT name FROM sqlite_sequence);
DROP TABLE seq_old;

INSERT INTO consoles (lane) VALUES ('hub');
