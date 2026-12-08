CREATE TABLE IF NOT EXISTS vendor_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  vendor TEXT NOT NULL,
  symbol TEXT NOT NULL,
  spot REAL,
  net_gex REAL,
  zero_gamma REAL,
  wall REAL,
  call_wall REAL,
  put_wall REAL,
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_vendor_symbol_ts
  ON vendor_snapshots (symbol, ts);
