-- v3.46: GET /jobs?updated_since finds the changed jobs through these indexes instead of reading every job.
CREATE INDEX jobs_updated ON jobs (updated_at);
CREATE INDEX questions_asked ON questions (asked_at);
CREATE INDEX questions_answered ON questions (answered_at);
CREATE INDEX job_flags_set ON job_flags (set_at);
CREATE INDEX job_flags_cleared ON job_flags (cleared_at);
CREATE INDEX job_progress_at ON job_progress (at);
