-- Contract v3.109: what a standing board's manager logged, and the owner's messages to the manager of any board.
-- board_id is a project's id or a standing board's. read_at: when the manager's run took the message; null on a log entry.
CREATE TABLE board_entries (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id   TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('log', 'message')),
  job_id     TEXT,
  text       TEXT NOT NULL,
  actor      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at    TEXT
);
CREATE INDEX board_entries_board ON board_entries (board_id, seq);
CREATE INDEX board_entries_unread ON board_entries (seq) WHERE kind = 'message' AND read_at IS NULL;

CREATE INDEX jobs_manager ON jobs (standing_board, created_at) WHERE idempotency_key >= 'pm:' AND idempotency_key < 'pm;';
