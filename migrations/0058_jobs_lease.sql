-- a669afb0: the minute lease check (src/lease.ts EXPIRED) seeks expired leases only, instead of every leased job.
CREATE INDEX jobs_lease ON jobs (lease_expires_at) WHERE state IN ('claimed', 'questions', 'running', 'qualifying', 'building') AND lease_expires_at IS NOT NULL;
-- The hourly link_uses prune (src/github.ts) range-reads the old uses instead of scanning the table.
CREATE INDEX link_uses_at ON link_uses (at);
