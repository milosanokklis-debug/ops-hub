-- Contract v3.104: what GET /boards and GET /boards/:id read.
-- #262: 0069's rule once more, for the jobs an older Worker inserted between 0069 and its deploy. updated_at stays.
UPDATE jobs SET priority = CASE
    WHEN auditor IS NOT NULL THEN 3
    WHEN idempotency_key GLOB 'kit-fault:*' THEN 0
    WHEN idempotency_key GLOB 'check-fix:*' THEN 1
    WHEN EXISTS (SELECT 1 FROM findings f WHERE f.id = substr(jobs.idempotency_key, 9, instr(substr(jobs.idempotency_key, 9), ':') - 1)
      AND f.auditor IN ('agent-improver', 'hub-improver')) THEN 3
    ELSE 1 END
  WHERE project_id IS NULL AND standing_board IS NULL
    AND (auditor IS NOT NULL OR idempotency_key GLOB 'kit-fault:*' OR idempotency_key GLOB 'check-fix:*' OR idempotency_key GLOB 'finding:*:fix:*');
UPDATE jobs SET standing_board = CASE
    WHEN lane <> 'hub' OR priority = 2 THEN 'general-' || lane
    WHEN priority = 3 THEN 'agent-improvement'
    ELSE 'hub-fixes' END
  WHERE project_id IS NULL AND standing_board IS NULL;

-- When the job entered its state; null on a job that has not changed state since its insert (reads use created_at).
ALTER TABLE jobs ADD COLUMN state_since TEXT;
UPDATE jobs SET state_since = updated_at;
-- A later rebuild of jobs must create this trigger again.
CREATE TRIGGER jobs_state_since AFTER UPDATE OF state ON jobs
WHEN NEW.state <> OLD.state
BEGIN
  UPDATE jobs SET state_since = NEW.updated_at WHERE id = NEW.id;
END;

-- src/routes/boards.ts spells the expressions and predicates literally to use these: https://www.sqlite.org/expridx.html
CREATE INDEX jobs_board_open ON jobs (COALESCE(project_id, standing_board), priority, created_at, id) WHERE state NOT IN ('done', 'failed', 'dead');
CREATE INDEX jobs_board_closed ON jobs (COALESCE(project_id, standing_board), state = 'done', COALESCE(closed_at, ''), id) WHERE state IN ('done', 'failed', 'dead');
CREATE INDEX questions_owner_open ON questions (job_id) WHERE answer IS NULL AND audience = 'owner';
CREATE INDEX project_changes_manager ON project_changes (project_id, seq) WHERE text GLOB 'manager:*';
-- GET /jobs without a filter reads its page in order instead of sorting every job, which makes room for the board reads in budget/d1-budget.json.
CREATE INDEX jobs_created ON jobs (created_at, id);
