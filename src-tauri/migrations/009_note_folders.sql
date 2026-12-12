-- 笔记本（文件夹）系统：轻量精装笔记本封面 + 便签可选归属
CREATE TABLE IF NOT EXISTS note_folders (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  color      TEXT NOT NULL DEFAULT 'blue',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_note_folders_order
  ON note_folders(sort_order ASC, created_at ASC);

ALTER TABLE notes ADD COLUMN folder_id TEXT;

CREATE INDEX IF NOT EXISTS idx_notes_folder_id
  ON notes(folder_id);
