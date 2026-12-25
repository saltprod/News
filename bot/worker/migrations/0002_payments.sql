-- Paid access through Telegram Stars
CREATE TABLE plans (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  price INTEGER NOT NULL,          -- Stars per period
  period INTEGER NOT NULL,         -- seconds; Telegram subscriptions are 30 days (2592000)
  trial_days INTEGER NOT NULL DEFAULT 0
);
INSERT INTO plans (id, title, price, period, trial_days) VALUES ('trader', 'Трейдер', 150, 2592000, 3);

-- Current access per person: one row, extended by payments, trials and grants
CREATE TABLE access (
  user_id INTEGER PRIMARY KEY,
  plan TEXT NOT NULL,
  source TEXT NOT NULL,            -- stars | trial | admin_grant
  expires_at INTEGER NOT NULL,     -- unix seconds
  sub_charge_id TEXT,              -- the subscription's first payment, to cancel it
  canceled INTEGER NOT NULL DEFAULT 0,
  trial_used INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE payments (
  charge_id TEXT PRIMARY KEY,      -- telegram_payment_charge_id: makes processing idempotent
  user_id INTEGER NOT NULL,
  plan TEXT NOT NULL,
  amount INTEGER NOT NULL,         -- Stars
  date INTEGER NOT NULL,
  recurring INTEGER NOT NULL DEFAULT 0,
  first_recurring INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  refunded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX payments_by_date ON payments (date);
CREATE INDEX payments_by_user ON payments (user_id, date);

-- /paysupport: the next message within this time goes to the owner
ALTER TABLE users ADD COLUMN support_until INTEGER;
