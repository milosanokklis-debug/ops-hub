-- v3.49: the one target of an auditor's test run (POST /admin/auditors/:key/test); null for every other job.
ALTER TABLE jobs ADD COLUMN test_target TEXT;
