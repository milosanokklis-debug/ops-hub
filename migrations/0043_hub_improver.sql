-- v3.64: the hub-improver auditor, off and monthly until the owner turns it on.
INSERT INTO improvement_agents (key, enabled, cadence, updated_at) VALUES ('hub-improver', 0, 'monthly', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
