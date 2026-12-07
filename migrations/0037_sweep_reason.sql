-- Why a command was created (scheduled, early, manual) and which of those triggered a sweep report. Additive only.
ALTER TABLE commands ADD COLUMN reason TEXT;
ALTER TABLE sweeps ADD COLUMN trigger TEXT;
