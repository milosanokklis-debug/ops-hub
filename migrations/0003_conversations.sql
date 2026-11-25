-- Conversation history (contract v2.1): one thread shared by the website chat and the PC concierge.
-- seq orders messages (timestamps can tie); id is the public message id.
CREATE TABLE conversation_messages (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  id               TEXT NOT NULL UNIQUE,
  conversation_id  TEXT NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  text             TEXT NOT NULL,
  data             TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(data)),
  at               TEXT NOT NULL
);
CREATE INDEX conversation_messages_conv ON conversation_messages (conversation_id, seq);
