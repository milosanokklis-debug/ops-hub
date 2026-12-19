-- Contract v3.76: job proofs. A Builder's machine-checkable evidence per handoff step; opsctl gates the merge on them.
CREATE TABLE job_proofs (
  id         TEXT PRIMARY KEY,
  job_id     TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  step       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('test-red', 'test-green', 'lint', 'typecheck', 'ci', 'commit', 'screenshot', 'command', 'file', 'simplicity', 'rerun')),
  repo       TEXT,
  sha        TEXT,
  command    TEXT,
  exit_code  INTEGER,
  excerpt    TEXT,
  link       TEXT,
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX job_proofs_job ON job_proofs (job_id, created_at);
-- The proof cap (300 a job) reads this counter instead of counting the job's proofs.
ALTER TABLE jobs ADD COLUMN proof_count INTEGER NOT NULL DEFAULT 0;
