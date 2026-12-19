-- Contract v3.76: an AUTO project waits at the done gate until the project manager's final verification.
ALTER TABLE projects ADD COLUMN verify_requested_at TEXT;
ALTER TABLE projects ADD COLUMN verified_at TEXT;
