-- TON wallets connected through TON Connect, swaps made from the app, owner settings
ALTER TABLE users ADD COLUMN wallet TEXT;        -- user-friendly address, as reported by the app
ALTER TABLE users ADD COLUMN wallet_at INTEGER;

CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
INSERT INTO settings (key, value) VALUES ('swap_fee_bps', '50');   -- service fee on swaps, 0.5 %, max 100 (STON.fi limit)

CREATE TABLE swaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  wallet TEXT NOT NULL,
  offer TEXT NOT NULL, ask TEXT NOT NULL,          -- symbols
  offer_units TEXT NOT NULL, ask_units TEXT NOT NULL,
  usd REAL,                                        -- size in dollars at quote time
  fee_bps INTEGER NOT NULL DEFAULT 0,
  router TEXT,
  date INTEGER NOT NULL
);
CREATE INDEX swaps_by_date ON swaps (date);
