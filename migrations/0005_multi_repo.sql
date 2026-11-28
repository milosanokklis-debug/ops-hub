-- Jobs may touch several repos (hub-multi-repo). Additive: two nullable JSON-text columns, existing rows unchanged.
-- related_repos: JSON array of owner/name (at most 5, never the primary repo). pr_urls: JSON array of GitHub PR urls.
ALTER TABLE jobs ADD COLUMN related_repos TEXT;
ALTER TABLE jobs ADD COLUMN pr_urls TEXT;
