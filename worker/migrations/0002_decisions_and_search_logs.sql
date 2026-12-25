-- Migration 0002: Persist Decisions API ranking scores, generation/decision models, and background search logs

ALTER TABLE pyq_pills ADD COLUMN rsi_score REAL;
ALTER TABLE pyq_pills ADD COLUMN decision_model TEXT NOT NULL DEFAULT '';
ALTER TABLE pyq_pills ADD COLUMN rsi_taste REAL;
ALTER TABLE pyq_pills ADD COLUMN rsi_hl REAL;
ALTER TABLE pyq_pills ADD COLUMN rsi_anchor REAL;
ALTER TABLE pyq_pills ADD COLUMN rank_source TEXT NOT NULL DEFAULT 'model';

CREATE INDEX IF NOT EXISTS idx_pills_rank ON pyq_pills(is_active, status, rsi_score DESC);

ALTER TABLE pyq_topics ADD COLUMN last_model TEXT NOT NULL DEFAULT 'gemini-helium';
ALTER TABLE pyq_topics ADD COLUMN last_thinking_level TEXT NOT NULL DEFAULT 'low';
ALTER TABLE pyq_topics ADD COLUMN last_decision_model TEXT NOT NULL DEFAULT '';
ALTER TABLE pyq_topics ADD COLUMN avg_rsi_score REAL;

ALTER TABLE rsi_distill_log ADD COLUMN model TEXT NOT NULL DEFAULT 'gemini-helium';
ALTER TABLE rsi_distill_log ADD COLUMN thinking_level TEXT NOT NULL DEFAULT 'medium';

CREATE TABLE IF NOT EXISTS search_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  query TEXT NOT NULL,
  norm_query TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'vault_search',
  scope TEXT NOT NULL DEFAULT 'ALL',
  result_count INTEGER,
  cache_hit INTEGER NOT NULL DEFAULT 0,
  model TEXT NOT NULL DEFAULT '',
  thinking_level TEXT NOT NULL DEFAULT '',
  decision_model TEXT NOT NULL DEFAULT '',
  has_image INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_search_logs_created ON search_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_search_logs_norm ON search_logs(norm_query, source);
