CREATE TABLE IF NOT EXISTS gex_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  symbol TEXT NOT NULL,
  scope TEXT NOT NULL,
  spot REAL,
  net_gex REAL,
  net_dex REAL,
  wall REAL,
  zero_gamma REAL,
  regime TEXT,
  expiry TEXT
);

CREATE INDEX IF NOT EXISTS idx_gex_symbol_scope_ts
  ON gex_snapshots (symbol, scope, ts);
