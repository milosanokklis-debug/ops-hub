-- Contract v3.113: the manager's replies to the owner's messages, and one short memory per board.
-- reply_to is the seq of the owner's message that a log entry answers; proposal is JSON {goal?, limits?} the owner may
-- save, never applied by the hub. message_seq is the owner's message a memory item comes from, null for the manager's own.
ALTER TABLE board_entries ADD COLUMN reply_to INTEGER;
ALTER TABLE board_entries ADD COLUMN proposal TEXT;
CREATE INDEX board_entries_chat ON board_entries (board_id, seq) WHERE kind = 'message' OR reply_to IS NOT NULL;

CREATE TABLE board_memory (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id    TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('decision', 'preference', 'open')),
  text        TEXT NOT NULL,
  message_seq INTEGER,
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX board_memory_board ON board_memory (board_id, id);
