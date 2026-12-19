-- Contract v3.76: a project console is a console terminal row tied to one project (at most one per project), and a
-- project has a kind: coding (planned in sections) or workspace (no repo, no plan, the console is its surface).
ALTER TABLE consoles ADD COLUMN project_id TEXT;
CREATE UNIQUE INDEX consoles_project ON consoles (project_id) WHERE project_id IS NOT NULL;
ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'coding' CHECK (kind IN ('coding', 'workspace'));
-- The pending poll reads the open lane terminals and only the busy project consoles (an owner message waiting or a
-- turn held), so an idle project console costs no rows. These two replace consoles_open.
DROP INDEX consoles_open;
CREATE INDEX consoles_lane_open ON consoles (lane, terminal) WHERE closed_at IS NULL AND project_id IS NULL;
CREATE INDEX consoles_project_busy ON consoles (lane, terminal)
  WHERE closed_at IS NULL AND project_id IS NOT NULL AND (owner_waiting_at IS NOT NULL OR turn_id IS NOT NULL);
