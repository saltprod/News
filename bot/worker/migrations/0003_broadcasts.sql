-- Messages from the owner to everyone (or a group) who uses the bot
CREATE TABLE broadcasts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  photo_file_id TEXT,              -- Telegram file id from the owner's preview, reused for everyone
  audience TEXT NOT NULL,          -- all | free | paid
  button INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE deliveries (
  broadcast_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  status TEXT NOT NULL,            -- pending | sent | failed | blocked
  PRIMARY KEY (broadcast_id, user_id)
);
