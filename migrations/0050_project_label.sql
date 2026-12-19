-- Contract v3.76: the owner's own label on a project (ongoing, paused, done, archived or a short custom label).
-- Separate from the system state; NULL means no label.
ALTER TABLE projects ADD COLUMN label TEXT;
