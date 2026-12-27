-- Contract v3.108: what a managed project's manager may do without asking. limits is JSON {version, rules, notes}, the
-- list the owner approved; limits_draft is JSON {rules, notes}, the planner's proposal. Null on every old project.
ALTER TABLE projects ADD COLUMN limits TEXT;
ALTER TABLE projects ADD COLUMN limits_draft TEXT;
