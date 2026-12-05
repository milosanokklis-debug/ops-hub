-- GET /events?type=...&since=<id> (the planner's replan poll, every minute) must read only the matching rows. 0011 made
-- this index; IF NOT EXISTS makes sure a database that lacks it gets it, and changes nothing where it is.
CREATE INDEX IF NOT EXISTS events_type_id ON events (type, id);
