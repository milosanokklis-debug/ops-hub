-- Contract v3.25: a job's drive, picked by the owner. auto is today's behaviour, so every existing job gets it.
-- A PLAN job merges only once the owner allowed it (merge_allowed_at / merge_allowed_by). Additive only.
ALTER TABLE jobs ADD COLUMN drive TEXT NOT NULL DEFAULT 'auto' CHECK (drive IN ('plan', 'auto'));
ALTER TABLE jobs ADD COLUMN merge_allowed_at TEXT;
ALTER TABLE jobs ADD COLUMN merge_allowed_by TEXT;
