-- Contract v3.120: a project always runs in AUTO once it is started; PLAN is only for planning it. An active or paused
-- project becomes AUTO, and so do the open section and change jobs of every project that is not over. A plan job, a job
-- that talks to a UI agent and an audit proposal (a finding's fix job) stay as they are, and so does every closed job.
UPDATE projects SET drive = 'auto' WHERE drive = 'plan' AND state IN ('active', 'paused');

-- An AUTO job has no chat, so the owner's unread messages move to decision_note, which the next Qualifier reads as
-- instructions; a Qualifier already at work has not seen them, so its claim is dropped and a fresh one takes the job.
UPDATE jobs SET
  drive = 'auto',
  decision_note = CASE WHEN t.unread IS NULL THEN decision_note ELSE COALESCE(decision_note || char(10, 10), '') || t.unread END,
  chat_read_seq = COALESCE(t.last_seq, chat_read_seq),
  claimed_by = CASE WHEN t.unread IS NOT NULL AND state = 'qualifying' THEN NULL ELSE claimed_by END,
  lease_expires_at = CASE WHEN t.unread IS NOT NULL AND state = 'qualifying' THEN NULL ELSE lease_expires_at END
FROM (
  SELECT j.id AS job_id,
    (SELECT group_concat(text, char(10, 10)) FROM (
      SELECT json_extract(m.body, '$.text') AS text FROM job_messages m
      WHERE m.job_id = j.id AND m.role = 'owner' AND m.seq > j.chat_read_seq ORDER BY m.seq)) AS unread,
    (SELECT MAX(m.seq) FROM job_messages m WHERE m.job_id = j.id AND m.role = 'owner' AND m.seq > j.chat_read_seq) AS last_seq
  FROM jobs j JOIN projects p ON p.id = j.project_id
  WHERE j.drive = 'plan' AND j.project_role IN ('section', 'change') AND j.state NOT IN ('done', 'failed', 'dead')
    AND p.state IN ('planning', 'active', 'paused')
    AND COALESCE(j.requested_agent, '') NOT IN ('ui-tokens', 'ui-components', 'ui-layout', 'ui-state', 'ui-qa')
    AND NOT EXISTS (SELECT 1 FROM findings f WHERE f.fix_job_id = j.id)
) AS t
WHERE jobs.id = t.job_id;
