-- A job past qualification always has an agent and a tier. Old rows get the defaults; the legacy agent "builder" is ops-builder.
UPDATE jobs SET agent = 'ops-builder' WHERE agent = 'builder';
UPDATE jobs SET agent = 'ops-builder'
  WHERE state IN ('awaiting_approval', 'approved', 'building', 'review', 'done') AND flow = 'v3' AND (agent IS NULL OR agent = '');
UPDATE jobs SET tier = 'sonnet'
  WHERE state IN ('awaiting_approval', 'approved', 'building', 'review', 'done') AND flow = 'v3' AND tier IS NULL;
