-- v3.38: a section the owner (or the planner) marked to start together with others; the tick starts it once ready,
-- even beside an active section, and clears the mark when it sets the section's job.
ALTER TABLE project_sections ADD COLUMN start_requested_at TEXT;
