-- v3.100: ui-builder and ui-forge are removed. Jobs waiting on them go back to the Qualifier; running and ended jobs keep their row.
UPDATE jobs SET state = 'qualifying', agent = NULL, attempts = 0, claimed_by = NULL, lease_expires_at = NULL,
    decision_note = 'the hub removed agent ' || agent || ': qualify again with a live agent', updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  WHERE state IN ('awaiting_approval', 'approved') AND agent IN ('ui-builder', 'ui-forge');
UPDATE jobs SET requested_agent = NULL
  WHERE state IN ('draft', 'qualifying', 'needs_answers', 'awaiting_approval', 'approved') AND requested_agent IN ('ui-builder', 'ui-forge');
