-- d781c49c: a PR of a job is settled when it merged or was dropped with a reason; a done job with an unsettled PR can be reopened.
ALTER TABLE job_prs ADD COLUMN dropped_at TEXT;
ALTER TABLE job_prs ADD COLUMN dropped_reason TEXT;
ALTER TABLE jobs ADD COLUMN reopens INTEGER NOT NULL DEFAULT 0;
-- Why this done job must never be reopened by the safety net (null: it may).
ALTER TABLE jobs ADD COLUMN reopen_hold TEXT;
CREATE INDEX job_prs_job ON job_prs (job_id);
-- GET /prs?unfinished=1 spells this predicate literally to use it: https://www.sqlite.org/partialindex.html
CREATE INDEX job_prs_unsettled ON job_prs (lane, opened_at) WHERE state != 'merged' AND dropped_at IS NULL;
UPDATE jobs SET reopen_hold = 'finished by job 9531b3d0' WHERE id = '79d05d29-af7f-4daa-a19e-0bc7cd2b6a3c';
