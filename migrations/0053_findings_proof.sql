-- Contract v3.79: proof-first for every agent. A finding carries its proof (JSON items, at most 4000 characters);
-- rows stored before this have NULL and read as unproven. job_proofs also takes the claim kinds qa, review, answer
-- and fix (a verdict's, an answer's or a fix's proof): SQLite cannot widen a CHECK, so the table is rebuilt.
ALTER TABLE findings ADD COLUMN proof TEXT;

CREATE TABLE job_proofs_new (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  step       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('test-red', 'test-green', 'lint', 'typecheck', 'ci', 'commit', 'screenshot', 'command', 'file', 'simplicity', 'rerun', 'qa', 'review', 'answer', 'fix')),
  repo       TEXT,
  sha        TEXT,
  command    TEXT,
  exit_code  INTEGER,
  excerpt    TEXT,
  link       TEXT,
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO job_proofs_new (id, job_id, step, kind, repo, sha, command, exit_code, excerpt, link, actor, created_at)
  SELECT id, job_id, step, kind, repo, sha, command, exit_code, excerpt, link, actor, created_at FROM job_proofs;
DROP TABLE job_proofs;
ALTER TABLE job_proofs_new RENAME TO job_proofs;
CREATE INDEX job_proofs_job ON job_proofs (job_id, created_at);
