-- Column installation is guarded by table_info in storage/mod.rs.
-- Cover imports, remote writes and folder operations as well as editor updates.
CREATE TRIGGER IF NOT EXISTS notes_local_revision
AFTER UPDATE ON notes
WHEN NEW.revision = OLD.revision AND (
  NEW.title IS NOT OLD.title OR NEW.body IS NOT OLD.body OR
  NEW.color IS NOT OLD.color OR NEW.font IS NOT OLD.font OR
  NEW.appearance_json IS NOT OLD.appearance_json OR NEW.pinned IS NOT OLD.pinned OR
  NEW.status IS NOT OLD.status OR NEW.folder_id IS NOT OLD.folder_id OR
  NEW.sort_order IS NOT OLD.sort_order
)
BEGIN
  UPDATE notes SET revision = OLD.revision + 1 WHERE rowid_id = NEW.rowid_id;
END;

CREATE TABLE IF NOT EXISTS note_desktop_stacks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', source_folder_id TEXT,
  note_ids_json TEXT NOT NULL DEFAULT '[]', active_index INTEGER NOT NULL DEFAULT 0,
  always_on_top INTEGER NOT NULL DEFAULT 0, monitor_id TEXT,
  x_ratio REAL, y_ratio REAL, width REAL, height REAL,
  content_mode TEXT NOT NULL DEFAULT 'full', updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS note_desktop_placements (
  note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
  display_mode TEXT NOT NULL DEFAULT 'editor', content_mode TEXT NOT NULL DEFAULT 'full',
  monitor_id TEXT, x_ratio REAL, y_ratio REAL, width REAL, height REAL,
  resident INTEGER NOT NULL DEFAULT 0, always_on_top INTEGER NOT NULL DEFAULT 0,
  restore_on_startup INTEGER NOT NULL DEFAULT 1, locked INTEGER NOT NULL DEFAULT 0,
  stack_id TEXT REFERENCES note_desktop_stacks(id) ON DELETE SET NULL, updated_at INTEGER NOT NULL
);
