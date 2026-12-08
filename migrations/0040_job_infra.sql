-- Contract v3.60: the Qualifier's infra estimate and QA Kevin's final infra review of a work-lane job, JSON text; null when none.
ALTER TABLE jobs ADD COLUMN infra_estimate TEXT;
ALTER TABLE jobs ADD COLUMN infra_review TEXT;
-- GET /infra/grafana-usage sums the work-lane jobs that carry an estimate, through this index.
CREATE INDEX jobs_infra ON jobs (lane) WHERE infra_estimate IS NOT NULL;
