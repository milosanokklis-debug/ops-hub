-- Lane console wakes less (owner request, cost): it only gets event messages for the qualification steps of jobs it
-- created itself (created_by console:<lane>): job.qualified (a handoff waits for approval) and question.asked with
-- audience owner (the Qualifier asks). Every other job event no longer reaches the console; the owner asks it instead.
DROP TRIGGER IF EXISTS console_events;
CREATE TRIGGER console_events AFTER INSERT ON events
WHEN NEW.actor NOT LIKE 'console:%' AND NEW.type IN ('job.qualified', 'question.asked')
  AND (SELECT created_by FROM jobs
       WHERE id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END) LIKE 'console:%'
  AND (NEW.type <> 'question.asked' OR COALESCE((SELECT audience FROM questions WHERE id = NEW.subject_id), 'owner') = 'owner')
BEGIN
  INSERT INTO console_messages (lane, role, kind, body, created_at)
  SELECT j.lane, 'event', 'event',
    json_object('type', NEW.type, 'job_id', j.id, 'repo', j.repo, 'title', substr(j.title, 1, 300), 'state', j.state,
      'actor', NEW.actor, 'data', json(NEW.data),
      'text', CASE NEW.type
        WHEN 'question.asked' THEN (SELECT substr(text, 1, 2000) FROM questions WHERE id = NEW.subject_id)
      END),
    NEW.at
  FROM jobs j
  WHERE j.id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END;
  UPDATE consoles SET first_event_at = COALESCE(first_event_at, NEW.at), last_event_at = MAX(COALESCE(last_event_at, ''), NEW.at), events_waiting = events_waiting + 1
  WHERE lane = (SELECT lane FROM jobs WHERE id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END);
END;
