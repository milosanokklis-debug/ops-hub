-- v3.54: hourly heartbeat metrics per device for GET /admin/health metrics_history, kept 7 days like heartbeats.
-- avg of cpu, mem, swap and load1; min of disk_free_gb (the worst case). hour is the hour start (ISO).
CREATE TABLE heartbeat_hourly (
  device_id     TEXT NOT NULL,
  hour          TEXT NOT NULL,
  cpu_pct       REAL,
  mem_pct       REAL,
  swap_pct      REAL,
  disk_free_gb  REAL,
  load1         REAL,
  PRIMARY KEY (device_id, hour)
) WITHOUT ROWID;

-- Backfill the last 7 days once, at deploy.
INSERT INTO heartbeat_hourly (device_id, hour, cpu_pct, mem_pct, swap_pct, disk_free_gb, load1)
SELECT device_id, substr(at, 1, 13) || ':00:00.000Z', avg(cpu_pct), avg(mem_pct), avg(swap_pct), min(disk_free_gb), avg(load1)
FROM heartbeats WHERE at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')
GROUP BY 1, 2;

-- GET /admin/health's latest auditor runs: seek role 'auditor' instead of walking every run.
CREATE INDEX agent_runs_role_agent ON agent_runs (role, agent, started_at);
