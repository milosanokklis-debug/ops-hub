-- D1 rows read and written per UTC day per cron loop (`loop:<name>`) or HTTP route (`route:<METHOD> <path pattern>`),
-- flushed with d1_usage in one batch (src/d1-budget.ts); their sum is d1_usage's total. Pruned after 14 days.
CREATE TABLE d1_usage_keys (
  day           TEXT NOT NULL,
  key           TEXT NOT NULL,
  rows_read     INTEGER NOT NULL DEFAULT 0,
  rows_written  INTEGER NOT NULL DEFAULT 0,
  calls         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, key)
);
