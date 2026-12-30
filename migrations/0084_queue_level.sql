-- One queue per lane: a waiting job rises with time, and a restarted one goes first in its level. `priority` stays as set.
ALTER TABLE jobs ADD COLUMN queue_rise INTEGER NOT NULL DEFAULT 0;
-- The part of queue_rise that a job kept from earlier waits when its lease ran out.
ALTER TABLE jobs ADD COLUMN queue_rise_kept INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN queue_restarted INTEGER NOT NULL DEFAULT 0;
-- When the current wait started; null on a job that has waited since its insert (reads use created_at).
ALTER TABLE jobs ADD COLUMN waiting_since TEXT;
-- 1: the owner chose the priority, so no agent changes it.
ALTER TABLE jobs ADD COLUMN priority_by_owner INTEGER NOT NULL DEFAULT 0;
UPDATE jobs SET waiting_since = state_since WHERE state IN ('ready', 'qualifying', 'approved');
UPDATE jobs SET priority_by_owner = 1 WHERE (SELECT actor FROM events WHERE subject_id = jobs.id AND type = 'job.priority' ORDER BY id DESC LIMIT 1) LIKE 'person:%';

-- src/boards.ts spells the level the same way; SQLite uses an expression index only for a literal match: https://www.sqlite.org/expridx.html
DROP INDEX jobs_waiting;
CREATE INDEX jobs_waiting ON jobs (lane, state, MAX(MIN(priority, 1), priority - queue_rise), queue_restarted DESC, created_at, id) WHERE state IN ('ready', 'qualifying', 'approved');

DROP INDEX jobs_board_open;
CREATE INDEX jobs_board_open ON jobs (COALESCE(project_id, standing_board), MAX(MIN(priority, 1), priority - queue_rise), queue_restarted DESC, created_at, id) WHERE state NOT IN ('done', 'failed', 'dead');

-- Every way into a waiting state, and a Qualifier's job that lost its holder. A job whose lease ran out keeps its rise.
-- A later rebuild of jobs must create this trigger again.
CREATE TRIGGER jobs_queue_enter AFTER UPDATE OF state, claimed_by ON jobs
WHEN NEW.state IN ('ready', 'qualifying', 'approved') AND (NEW.state <> OLD.state OR (OLD.claimed_by IS NOT NULL AND NEW.claimed_by IS NULL))
BEGIN
  UPDATE jobs SET
    waiting_since = NEW.updated_at,
    (queue_rise, queue_rise_kept) = (SELECT kept, kept FROM (SELECT CASE WHEN OLD.state IN ('claimed', 'questions', 'running', 'building', NEW.state) AND OLD.lease_expires_at <= NEW.updated_at THEN OLD.queue_rise ELSE 0 END AS kept)),
    queue_restarted = CASE WHEN OLD.state = 'draft' OR (NEW.state = 'approved' AND OLD.state IN ('qualifying', 'needs_answers', 'awaiting_approval')) THEN queue_restarted ELSE 1 END
  WHERE id = NEW.id;
END;

-- The priority of the jobs a plan section and a repeating schedule start.
ALTER TABLE project_sections ADD COLUMN priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3);
ALTER TABLE project_sections ADD COLUMN priority_by_owner INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_schedules ADD COLUMN priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 0 AND 3);
ALTER TABLE project_schedules ADD COLUMN priority_by_owner INTEGER NOT NULL DEFAULT 0;
