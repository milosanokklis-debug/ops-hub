-- Contract v3.75: a project console is a console terminal row tied to one project (at most one per project), and a
-- project has a kind: coding (planned in sections) or workspace (no repo, no plan, the console is its surface).
ALTER TABLE consoles ADD COLUMN project_id TEXT;
CREATE UNIQUE INDEX consoles_project ON consoles (project_id) WHERE project_id IS NOT NULL;
ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'coding' CHECK (kind IN ('coding', 'workspace'));
