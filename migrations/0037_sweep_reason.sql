-- Why a command was created (scheduled, early, manual) and which of those triggered a sweep report. Additive only.
ALTER TABLE commands ADD COLUMN reason TEXT;
ALTER TABLE sweeps ADD COLUMN trigger TEXT;
-- GET /admin/auditors reads the last 7 days of sweeps and the latest one by created_at.
CREATE INDEX sweeps_created ON sweeps (created_at);
