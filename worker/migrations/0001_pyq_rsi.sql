CREATE TABLE IF NOT EXISTS pyq_topics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  norm_query TEXT NOT NULL UNIQUE,
  display_query TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'AUTO',
  version INTEGER NOT NULL DEFAULT 1,
  hit_count INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pyq_pills (
  id TEXT PRIMARY KEY,
  topic_id INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  slot_idx INTEGER NOT NULL,
  tag TEXT NOT NULL,
  role TEXT NOT NULL,
  title TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT 'high',
  body TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'gemini-helium',
  thinking_level TEXT NOT NULL DEFAULT 'low',
  status TEXT NOT NULL DEFAULT 'neutral',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  feedback_at TEXT,
  FOREIGN KEY (topic_id) REFERENCES pyq_topics(id)
);

CREATE INDEX IF NOT EXISTS idx_pills_topic_active ON pyq_pills(topic_id, is_active, slot_idx);
CREATE INDEX IF NOT EXISTS idx_pills_status_tag ON pyq_pills(status, tag, feedback_at DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS pyq_pills_fts USING fts5(
  pill_id UNINDEXED,
  query_text,
  title,
  source,
  body,
  tokenize = 'porter unicode61'
);

CREATE TABLE IF NOT EXISTS rsi_profile (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  playbook_version INTEGER NOT NULL DEFAULT 0,
  playbook_text TEXT NOT NULL DEFAULT '',
  likes_at_last_distill INTEGER NOT NULL DEFAULT 0,
  total_likes INTEGER NOT NULL DEFAULT 0,
  total_dislikes INTEGER NOT NULL DEFAULT 0,
  total_runs INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rsi_distill_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  playbook_version INTEGER NOT NULL,
  liked_sample_count INTEGER NOT NULL,
  disliked_sample_count INTEGER NOT NULL,
  playbook_text TEXT NOT NULL,
  created_at TEXT NOT NULL
);

INSERT OR IGNORE INTO rsi_profile (id, playbook_version, playbook_text, updated_at)
VALUES (1, 0, '', datetime('now'));
