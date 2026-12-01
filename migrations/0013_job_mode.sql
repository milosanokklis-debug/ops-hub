-- A job has a build mode: light or critical. Today's builders run without reviewers, which is light, so every job
-- past qualification gets light. Draft, qualifying and v1 jobs stay null until qualify sets it.
ALTER TABLE jobs ADD COLUMN mode TEXT;
UPDATE jobs SET mode = 'light'
  WHERE state IN ('awaiting_approval', 'approved', 'building', 'review', 'done') AND flow = 'v3';
