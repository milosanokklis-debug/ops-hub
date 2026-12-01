-- GET /events?type=...&since=<id> (the planner's replan poll, once a minute) filtered by type with no index, so it read
-- every event after the cursor on each call (D1 Free: ~2M rows read a day). With (type, id) it reads only matching rows.
CREATE INDEX events_type_id ON events (type, id);
