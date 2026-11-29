-- Contract v3.13: proposals belong to a lane. Existing rows are personal.
ALTER TABLE proposals ADD COLUMN lane TEXT NOT NULL DEFAULT 'personal' CHECK (lane IN ('personal', 'work'));
CREATE INDEX proposals_lane ON proposals (lane, state, created_at);
