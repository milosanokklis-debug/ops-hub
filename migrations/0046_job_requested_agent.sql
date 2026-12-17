-- Contract v3.67: the Builder agent the owner picked when creating a job (one of AGENTS); null when not picked.
ALTER TABLE jobs ADD COLUMN requested_agent TEXT;
