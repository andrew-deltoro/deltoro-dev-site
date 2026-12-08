CREATE TABLE IF NOT EXISTS marker_ledger (
  id TEXT PRIMARY KEY,
  network TEXT,
  symbol TEXT NOT NULL,
  kind TEXT,
  side TEXT,
  entry REAL,
  stop REAL,
  target REAL,
  result TEXT,
  mfe REAL,
  mae REAL,
  regime TEXT,
  wall REAL,
  vwap REAL,
  created_at INTEGER,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_marker_symbol_created
  ON marker_ledger (symbol, created_at);
