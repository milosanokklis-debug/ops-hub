-- Contract v3.28: when the owner was emailed about a usage-limit hit in this lane's current near_limit period.
-- Additive only; null outside a period and until the first hit in it.
ALTER TABLE usage_state ADD COLUMN hit_emailed_at TEXT;
