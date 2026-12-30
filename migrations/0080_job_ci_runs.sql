-- Contract v3.114: the completed CI runs on a job's branch (ops/<job id>), counted by the GitHub webhook. A job from
-- before this has no count (NULL), and never gets one: a part of its runs would look like all of them.
ALTER TABLE jobs ADD COLUMN ci_runs INTEGER DEFAULT 0;
UPDATE jobs SET ci_runs = NULL;
