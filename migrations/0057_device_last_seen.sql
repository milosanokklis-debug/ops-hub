-- a669afb0: a device's newest heartbeat time, so the runs reads and the prune need no heartbeats subquery per row.
ALTER TABLE devices ADD COLUMN last_seen_at TEXT;
UPDATE devices SET last_seen_at = m.at FROM (SELECT device_id, max(at) AS at FROM heartbeats GROUP BY device_id) m WHERE m.device_id = devices.id;
