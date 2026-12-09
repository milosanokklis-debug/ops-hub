-- v3.61: agent-improver runs monthly over every agent; a cadence the owner already changed stays.
UPDATE improvement_agents SET cadence = 'monthly', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE key = 'agent-improver' AND cadence = 'weekly';
