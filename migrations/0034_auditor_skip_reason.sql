-- v3.54: why the minute loop last skipped a due auditor (kill_switch, selftest_failed, job_open) and when; NULL once it runs.
ALTER TABLE improvement_agents ADD COLUMN last_skip_reason TEXT;
ALTER TABLE improvement_agents ADD COLUMN last_skip_at TEXT;
