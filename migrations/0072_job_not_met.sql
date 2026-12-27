-- 438a609b: JSON {items, reason, follow_up, by, at}: the after-merge items the owner ended the job without; null for any other job.
ALTER TABLE jobs ADD COLUMN not_met TEXT;
