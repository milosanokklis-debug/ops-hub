-- Contract v3.27: projects (multi-week, multi-repo work), their ordered sections and change log. Additive only.
CREATE TABLE projects (
  id               TEXT PRIMARY KEY,
  lane             TEXT NOT NULL CHECK (lane IN ('personal', 'work')),
  title            TEXT NOT NULL,
  proposal         TEXT NOT NULL,
  doc              TEXT NOT NULL DEFAULT '',
  doc_version      INTEGER NOT NULL DEFAULT 0,
  drive            TEXT NOT NULL DEFAULT 'plan' CHECK (drive IN ('plan', 'auto')),
  state            TEXT NOT NULL DEFAULT 'planning' CHECK (state IN ('planning', 'active', 'paused', 'done', 'archived')),
  repos            TEXT NOT NULL CHECK (json_valid(repos) AND json_type(repos) = 'array'),
  idempotency_key  TEXT NOT NULL UNIQUE,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  wtoken           TEXT
);
CREATE INDEX projects_lane_updated ON projects (lane, updated_at);

CREATE TABLE project_sections (
  id             TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL REFERENCES projects(id),
  key            TEXT NOT NULL,
  position       INTEGER NOT NULL,
  title          TEXT NOT NULL,
  summary        TEXT NOT NULL,
  repo           TEXT NOT NULL,
  related_repos  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(related_repos) AND json_type(related_repos) = 'array'),
  depends_on     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(depends_on) AND json_type(depends_on) = 'array'),
  job_id         TEXT,
  tries          INTEGER NOT NULL DEFAULT 0,
  skipped_at     TEXT,
  logged_state   TEXT CHECK (logged_state IN ('done', 'failed')),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE (project_id, key)
);

CREATE TABLE project_changes (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id   TEXT NOT NULL REFERENCES projects(id),
  kind         TEXT NOT NULL CHECK (kind IN ('doc', 'plan', 'section', 'job', 'scope', 'note')),
  section_key  TEXT,
  job_id       TEXT,
  text         TEXT NOT NULL,
  actor        TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX project_changes_project ON project_changes (project_id, seq);

ALTER TABLE jobs ADD COLUMN project_id TEXT;
ALTER TABLE jobs ADD COLUMN section_key TEXT;
ALTER TABLE jobs ADD COLUMN project_role TEXT CHECK (project_role IN ('plan', 'section', 'change'));
CREATE INDEX jobs_project ON jobs (project_id);
