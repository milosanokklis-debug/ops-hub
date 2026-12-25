-- Contract v3.103: project mode and goal, job priority, standing boards.
ALTER TABLE projects ADD COLUMN mode TEXT NOT NULL DEFAULT 'classic' CHECK (mode IN ('classic', 'managed'));
ALTER TABLE projects ADD COLUMN goal TEXT;

CREATE TABLE standing_boards (
  id   TEXT PRIMARY KEY,
  lane TEXT NOT NULL,
  name TEXT NOT NULL
);
INSERT INTO standing_boards (id, lane, name) VALUES
  ('hub-fixes', 'hub', 'Hub fixes'),
  ('agent-improvement', 'hub', 'Agent improvement'),
  ('general-personal', 'personal', 'General'),
  ('general-work', 'work', 'General'),
  ('general-hub', 'hub', 'General');

ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3);
-- Null exactly when project_id is set: a job is on its project's board or on one standing board.
ALTER TABLE jobs ADD COLUMN standing_board TEXT REFERENCES standing_boards (id);

-- The rule of src/boards.ts for the jobs that exist already. updated_at stays, or every updated_since reader reads all jobs again.
UPDATE jobs SET priority = CASE
    WHEN auditor IS NOT NULL THEN 3
    WHEN idempotency_key GLOB 'kit-fault:*' THEN 0
    WHEN idempotency_key GLOB 'check-fix:*' THEN 1
    WHEN EXISTS (SELECT 1 FROM findings f WHERE f.id = substr(jobs.idempotency_key, 9, instr(substr(jobs.idempotency_key, 9), ':') - 1)
      AND f.auditor IN ('agent-improver', 'hub-improver')) THEN 3
    ELSE 1 END
  WHERE project_id IS NULL AND (auditor IS NOT NULL OR idempotency_key GLOB 'kit-fault:*' OR idempotency_key GLOB 'check-fix:*' OR idempotency_key GLOB 'finding:*:fix:*');
UPDATE jobs SET standing_board = CASE
    WHEN lane <> 'hub' OR priority = 2 THEN 'general-' || lane
    WHEN priority = 3 THEN 'agent-improvement'
    ELSE 'hub-fixes' END
  WHERE project_id IS NULL;

CREATE INDEX jobs_waiting ON jobs (lane, state, priority, created_at, id) WHERE state IN ('ready', 'qualifying', 'approved');
