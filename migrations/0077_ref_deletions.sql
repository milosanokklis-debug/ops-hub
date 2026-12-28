-- Contract v3.111: a branch repair can also be the deletion of one ref (kind 'delete'), so target and commits become
-- nullable (SQLite cannot change a column: rebuilt as in 0076, no table has an FK to it), keeping every row, rowid and
-- index. For a deletion tip is the object the ref holds, commit_sha the commit behind it, and facts JSON {others,
-- others_total, pull, commit_count, commit_date}: what the owner is shown.
PRAGMA defer_foreign_keys = true;

CREATE TABLE branch_repairs_old AS SELECT rowid AS rid, * FROM branch_repairs;
DROP TABLE branch_repairs;
CREATE TABLE branch_repairs (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs (id),
  repo       TEXT NOT NULL,
  tip        TEXT NOT NULL,
  target     TEXT,
  commits    TEXT,
  why        TEXT NOT NULL,
  device_id  TEXT NOT NULL REFERENCES devices (id),
  state      TEXT NOT NULL CHECK (state IN ('open', 'running', 'done', 'failed', 'outdated', 'declined')),
  note       TEXT,
  command_id TEXT UNIQUE,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  decided_by TEXT,
  kind       TEXT NOT NULL DEFAULT 'move',
  ref        TEXT,
  commit_sha TEXT,
  facts      TEXT,
  backup_path   TEXT,
  backup_sha256 TEXT,
  deleted_at    TEXT,
  CHECK ((kind = 'move' AND target IS NOT NULL AND commits IS NOT NULL AND ref IS NULL)
    OR (kind = 'delete' AND ref IS NOT NULL AND commit_sha IS NOT NULL AND facts IS NOT NULL AND target IS NULL))
);
INSERT INTO branch_repairs (rowid, id, job_id, repo, tip, target, commits, why, device_id, state, note, command_id, created_at, updated_at, decided_by)
  SELECT rid, id, job_id, repo, tip, target, commits, why, device_id, state, note, command_id, created_at, updated_at, decided_by FROM branch_repairs_old ORDER BY rid;
DROP TABLE branch_repairs_old;
CREATE INDEX branch_repairs_job ON branch_repairs (job_id, created_at);
-- A failed move can be tried again, so it still waits; a failed deletion has spent its approval.
CREATE UNIQUE INDEX branch_repairs_one_open ON branch_repairs (job_id, repo COLLATE NOCASE, COALESCE(ref, ''))
  WHERE state IN ('open', 'running') OR (state = 'failed' AND kind = 'move');
