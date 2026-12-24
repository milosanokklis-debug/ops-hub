-- f25e64b8: the proof step keys ("3", "done:2") of a job that are proven only after its PRs merged, a JSON list.
ALTER TABLE jobs ADD COLUMN after_merge TEXT NOT NULL DEFAULT '[]';
