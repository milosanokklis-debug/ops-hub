-- Contract v3.74: Canvas sign-in from the site. A request is a timer run ('run') or a Canvas sign-in ('login') for one account label.
ALTER TABLE pc_agent_run_requests ADD COLUMN action TEXT NOT NULL DEFAULT 'run' CHECK (action IN ('run', 'login'));
ALTER TABLE pc_agent_run_requests ADD COLUMN label TEXT;
