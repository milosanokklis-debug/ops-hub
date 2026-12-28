-- Contract v3.112: the owner's approval of a ref deletion through his lane console.
-- from_owner is 1 only on a message the owner typed himself (never one with `via`), so older messages count as not his.
-- A running turn's messages are turn_from_seq < seq <= consumed_seq; NULL (a turn claimed before this) holds none.
-- approval is JSON {via, words, lane, terminal, turn_id, message_seq, at}; NULL is an approval on the website, or none.
ALTER TABLE console_messages ADD COLUMN from_owner INTEGER NOT NULL DEFAULT 0;
ALTER TABLE consoles ADD COLUMN turn_from_seq INTEGER;
ALTER TABLE branch_repairs ADD COLUMN approval TEXT;
CREATE INDEX branch_repairs_open_deletions ON branch_repairs (created_at, id) WHERE kind = 'delete' AND state = 'open';
