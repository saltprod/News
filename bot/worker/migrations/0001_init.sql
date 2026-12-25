-- People who wrote to the bot or opened the Mini App
CREATE TABLE users (
  id INTEGER PRIMARY KEY,         -- Telegram user id
  first_name TEXT,
  last_name TEXT,
  username TEXT,
  language TEXT,
  is_premium INTEGER DEFAULT 0,
  first_seen INTEGER NOT NULL,    -- unix seconds
  last_seen INTEGER NOT NULL,     -- last message or app open
  last_message INTEGER,
  last_open INTEGER,
  messages INTEGER DEFAULT 0,
  opens INTEGER DEFAULT 0,
  blocked INTEGER DEFAULT 0       -- 1 if they blocked the bot
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  date INTEGER NOT NULL,
  text TEXT
);
CREATE INDEX messages_by_user ON messages (user_id, date);
CREATE INDEX users_by_activity ON users (last_seen);
