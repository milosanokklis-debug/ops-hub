-- Contract v3.114: what the project managers propose to change in the hub or the agents, one proposal per cause, with one
-- row of evidence per job. excess_*: what the job took over the median of similar jobs. No FK to jobs, which gets rebuilt.
CREATE TABLE efficiency_proposals (
  id            TEXT PRIMARY KEY,
  cause         TEXT NOT NULL,
  board_id      TEXT NOT NULL REFERENCES standing_boards (id),
  title         TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'dismissed')),
  fix_job_id    TEXT,
  decided_by    TEXT,
  decided_at    TEXT,
  decision_note TEXT,
  created_at    TEXT NOT NULL
);
CREATE INDEX efficiency_proposals_cause ON efficiency_proposals (cause);
CREATE INDEX efficiency_proposals_open ON efficiency_proposals (created_at, id) WHERE state = 'open';

CREATE TABLE efficiency_evidence (
  proposal_id    TEXT NOT NULL REFERENCES efficiency_proposals (id),
  job_id         TEXT NOT NULL,
  at             TEXT NOT NULL,
  text           TEXT NOT NULL,
  excess_minutes REAL NOT NULL,
  excess_usd     REAL NOT NULL,
  PRIMARY KEY (proposal_id, job_id)
);
