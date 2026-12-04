-- The event log stays append-only, with one exception: job.renewed rows older than 7 days may be deleted (the hourly
-- prune, src/prune.ts). `at` is ISO 8601 with milliseconds and Z, the format strftime below produces.
DROP TRIGGER IF EXISTS events_no_delete;
CREATE TRIGGER events_no_delete BEFORE DELETE ON events
WHEN OLD.type != 'job.renewed' OR OLD.at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
