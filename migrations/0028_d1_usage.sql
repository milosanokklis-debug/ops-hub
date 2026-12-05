-- v3.45: the hub's own count of D1 rows read and written per UTC day (src/d1-budget.ts), for the daily read guard.
CREATE TABLE d1_usage (
  day           TEXT PRIMARY KEY,
  rows_read     INTEGER NOT NULL DEFAULT 0,
  rows_written  INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL
);
