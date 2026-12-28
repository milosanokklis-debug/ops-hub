-- Contract v3.115: a fast fix in a managed project: the small PR that merged on green, the PR that makes it permanent and,
-- if it was taken back, the PR that reverts it. A PR's sha is the only head the listener merges; a linked permanent PR has none.
CREATE TABLE fast_fixes (
  id            TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL REFERENCES projects (id),
  job_id        TEXT NOT NULL REFERENCES jobs (id),
  lane          TEXT NOT NULL,
  repo          TEXT NOT NULL,
  reason        TEXT NOT NULL,
  fast_pr       TEXT NOT NULL UNIQUE,
  fast_sha      TEXT NOT NULL,
  permanent_pr  TEXT,
  permanent_sha TEXT,
  undo_pr       TEXT,
  undo_sha      TEXT,
  undo_reason   TEXT,
  state         TEXT NOT NULL CHECK (state IN ('open', 'merged', 'closed', 'undone', 'dropped')),
  starter       TEXT NOT NULL CHECK (starter IN ('devops', 'pm')),
  started_by    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  merged_at     TEXT,
  permanent_at  TEXT,
  undo_at       TEXT,
  ended_at      TEXT,
  wtoken        TEXT,
  CHECK (state <> 'closed' OR permanent_pr IS NOT NULL),
  CHECK (state <> 'undone' OR undo_pr IS NOT NULL),
  CHECK ((state IN ('open', 'merged')) = (ended_at IS NULL))
);
-- The project and board reads: the rows without ended_at, and the newest ended ones.
CREATE INDEX fast_fixes_project ON fast_fixes (project_id, ended_at);
-- The foreign key: without it every write to jobs scans this table.
CREATE INDEX fast_fixes_job ON fast_fixes (job_id);
