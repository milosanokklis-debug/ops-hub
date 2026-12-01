-- Contract v3.19: the console wakes fast only for judgment events; device flags never reach it.
-- Oldest waiting urgent event (recomputed from the messages after consumed_seq, like the other waiting columns).
ALTER TABLE consoles ADD COLUMN urgent_waiting_at TEXT;

DROP TRIGGER console_events;
-- flag.set reaches the console only for helpmee; devops, stalled and question flags go to Devops and Steven.
-- An event is urgent when it needs a judgment: approval, an owner question, helpmee, a failure or a dead job.
CREATE TRIGGER console_events AFTER INSERT ON events
WHEN NEW.actor NOT LIKE 'console:%' AND NEW.type IN (
  'job.created', 'job.submitted', 'job.claimed', 'job.qualifying', 'job.qualified', 'job.approved', 'job.rejected',
  'job.running', 'job.reported', 'job.done', 'job.failed', 'job.cancelled', 'job.lease_expired',
  'question.asked', 'flag.set')
  AND (NEW.type != 'flag.set' OR json_extract(NEW.data, '$.kind') = 'helpmee')
BEGIN
  INSERT INTO console_messages (lane, role, kind, body, created_at)
  SELECT j.lane, 'event', 'event',
    json_object('type', NEW.type, 'job_id', j.id, 'repo', j.repo, 'title', substr(j.title, 1, 300), 'state', j.state,
      'actor', NEW.actor, 'data', json(NEW.data),
      'text', CASE NEW.type
        WHEN 'question.asked' THEN (SELECT substr(text, 1, 2000) FROM questions WHERE id = NEW.subject_id)
        WHEN 'flag.set' THEN (SELECT substr(reason, 1, 2000) FROM job_flags WHERE id = NEW.subject_id)
      END,
      'urgent', json(CASE WHEN NEW.type IN ('job.qualified', 'job.failed', 'flag.set')
        OR (NEW.type = 'question.asked' AND j.state = 'needs_answers')
        OR j.state = 'dead' OR json_extract(NEW.data, '$.state') = 'dead' THEN 'true' ELSE 'false' END)),
    NEW.at
  FROM jobs j
  WHERE j.id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END;
  UPDATE consoles SET first_event_at = COALESCE(first_event_at, NEW.at), last_event_at = MAX(COALESCE(last_event_at, ''), NEW.at), events_waiting = events_waiting + 1,
    urgent_waiting_at = (SELECT MIN(created_at) FROM console_messages
      WHERE lane = consoles.lane AND seq > consoles.consumed_seq AND role = 'event' AND json_extract(body, '$.urgent'))
  WHERE lane = (SELECT lane FROM jobs WHERE id = CASE WHEN NEW.type LIKE 'job.%' THEN NEW.subject_id ELSE json_extract(NEW.data, '$.job_id') END);
END;
