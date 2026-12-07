-- Human-friendly labels/notes for groups/servers and managers, strictly isolated by platform.
CREATE TABLE IF NOT EXISTS bot_directory_labels (
  entity_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL CHECK(platform IN ('discord', 'telegram')),
  kind TEXT NOT NULL CHECK(kind IN ('scope', 'manager')),
  display_name TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS bot_directory_labels_platform ON bot_directory_labels(platform, kind);
