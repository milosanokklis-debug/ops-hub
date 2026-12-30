-- Contract v3.122: one log per board of what its project manager (PM) was woken for, did and said, and the PM's state.
-- pm_log is append-only. Two kinds of row: a step of an event that the listener reported (source event), and one that
-- points at a board_entries row (entry_seq) or a project_changes row (change_seq), written by the triggers below.
-- No AUTOINCREMENT: no row is ever deleted, so seq still only grows, and AUTOINCREMENT would add about 9 rows read to
-- every insert on the two trigger tables, fired or not.
CREATE TABLE pm_log (
  seq        INTEGER PRIMARY KEY,
  lane       TEXT NOT NULL,
  board_id   TEXT NOT NULL,
  at         TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('event', 'action', 'message', 'reply')),
  job_id     TEXT,
  entry_seq  INTEGER,
  change_seq INTEGER,
  step       TEXT CHECK (step IN ('queued', 'started', 'ended', 'dropped')),
  event      TEXT,
  kind       TEXT,
  line       TEXT,
  run_key    TEXT,
  outcome    TEXT,
  started_at TEXT
);
-- An index ends in the rowid (seq), so these also serve ORDER BY at, seq and seq > ?.
CREATE INDEX pm_log_board_at ON pm_log (board_id, at);
CREATE INDEX pm_log_board ON pm_log (board_id);
CREATE INDEX pm_log_lane_at ON pm_log (lane, at);
CREATE INDEX pm_log_lane ON pm_log (lane);
CREATE INDEX pm_log_runs ON pm_log (board_id, at) WHERE step IN ('started', 'ended');
-- A report sent again stores nothing; a run starts and ends once.
CREATE UNIQUE INDEX pm_log_step ON pm_log (board_id, event, step, COALESCE(run_key, at)) WHERE source = 'event';

CREATE TABLE pm_state (
  board_id  TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  at        TEXT NOT NULL,
  body      TEXT NOT NULL
);

CREATE TRIGGER pm_log_entry AFTER INSERT ON board_entries
WHEN NEW.kind = 'message' OR NEW.reply_to IS NOT NULL OR NEW.text GLOB 'manager:*'
BEGIN
  INSERT INTO pm_log (lane, board_id, at, source, job_id, entry_seq)
    SELECT lane, NEW.board_id, NEW.created_at, CASE WHEN NEW.kind = 'message' THEN 'message' WHEN NEW.reply_to IS NOT NULL THEN 'reply' ELSE 'action' END, NEW.job_id, NEW.seq
    FROM (SELECT lane FROM projects WHERE id = NEW.board_id UNION ALL SELECT lane FROM standing_boards WHERE id = NEW.board_id);
END;

CREATE TRIGGER pm_log_change AFTER INSERT ON project_changes
WHEN NEW.text GLOB 'manager:*'
BEGIN
  INSERT INTO pm_log (lane, board_id, at, source, job_id, change_seq)
    SELECT lane, NEW.project_id, NEW.created_at, 'action', NEW.job_id, NEW.seq FROM projects WHERE id = NEW.project_id;
END;

-- What the managers logged and said before this migration, in time order.
INSERT INTO pm_log (lane, board_id, at, source, job_id, entry_seq, change_seq)
  SELECT b.lane, x.board_id, x.at, x.source, x.job_id, x.entry_seq, x.change_seq FROM (
    SELECT board_id, created_at AS at, CASE WHEN kind = 'message' THEN 'message' WHEN reply_to IS NOT NULL THEN 'reply' ELSE 'action' END AS source, job_id, seq AS entry_seq, NULL AS change_seq
      FROM board_entries WHERE kind = 'message' OR reply_to IS NOT NULL OR text GLOB 'manager:*'
    UNION ALL SELECT project_id, created_at, 'action', job_id, NULL, seq FROM project_changes WHERE text GLOB 'manager:*'
  ) x JOIN (SELECT id, lane FROM projects UNION ALL SELECT id, lane FROM standing_boards) b ON b.id = x.board_id
  ORDER BY x.at, x.entry_seq, x.change_seq;
