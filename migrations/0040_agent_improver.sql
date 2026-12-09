-- v3.60: the agent-improver auditor (research per agent), disabled and weekly like agent-audit.
INSERT INTO improvement_agents (key, enabled, cadence, updated_at) VALUES ('agent-improver', 0, 'weekly', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
