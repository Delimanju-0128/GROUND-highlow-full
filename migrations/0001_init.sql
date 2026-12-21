-- GROUND 하이로우 v1.4 D1 / SQLite Schema
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL,
  grade INTEGER NOT NULL,
  class_no INTEGER NOT NULL,
  student_no INTEGER NOT NULL,
  name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'WAITING', -- WAITING | IN_PRACTICE | IN_MAIN | COMPLETED | EXPIRED
  active_session_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entries_student_id ON entries(student_id);
CREATE INDEX IF NOT EXISTS idx_entries_status ON entries(status);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  student_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  mode TEXT NOT NULL, -- PRACTICE | MAIN
  status TEXT NOT NULL DEFAULT 'READY', -- READY | ACTIVE | FINISHED
  practice_index INTEGER,
  started_at INTEGER,
  ended_at INTEGER,
  vault INTEGER NOT NULL DEFAULT 0,
  pot INTEGER NOT NULL DEFAULT 100,
  streak INTEGER NOT NULL DEFAULT 0,
  max_streak INTEGER NOT NULL DEFAULT 0,
  final_score INTEGER NOT NULL DEFAULT 0,
  grade_level INTEGER NOT NULL DEFAULT 1,
  current_rank INTEGER NOT NULL,
  current_suit TEXT NOT NULL,
  draw_count INTEGER NOT NULL DEFAULT 0,
  tickets INTEGER NOT NULL DEFAULT 0,
  last_seq INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_student_id ON sessions(student_id);
CREATE INDEX IF NOT EXISTS idx_sessions_entry_id ON sessions(entry_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_sessions_mode ON sessions(mode);

CREATE TABLE IF NOT EXISTS moves (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  move_type TEXT NOT NULL, -- PREDICT | CASHOUT | STORE_ENTER | STORE_EXIT | STORE_BUY | ITEM_USE | JOKER | TIMEOUT | START
  choice TEXT,
  prev_rank INTEGER,
  prev_suit TEXT,
  next_rank INTEGER,
  next_suit TEXT,
  outcome TEXT,
  pot_before INTEGER,
  pot_after INTEGER,
  vault_before INTEGER,
  vault_after INTEGER,
  streak_before INTEGER,
  streak_after INTEGER,
  tickets_delta INTEGER NOT NULL DEFAULT 0,
  details_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_moves_session_id ON moves(session_id);

CREATE TABLE IF NOT EXISTS payouts (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL UNIQUE,
  student_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  final_score INTEGER NOT NULL,
  grade_level INTEGER NOT NULL,
  coins INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING | PAID | CANCELLED
  paid_at INTEGER,
  cancelled_at INTEGER,
  cancel_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_payouts_status ON payouts(status);
CREATE INDEX IF NOT EXISTS idx_payouts_student_id ON payouts(student_id);

CREATE TABLE IF NOT EXISTS allowances (
  student_id TEXT PRIMARY KEY,
  extra_plays INTEGER NOT NULL DEFAULT 0,
  main_plays_used INTEGER NOT NULL DEFAULT 0,
  practice_plays_used INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS blocked_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blocked_resolved ON blocked_attempts(resolved);
CREATE INDEX IF NOT EXISTS idx_blocked_student ON blocked_attempts(student_id);

CREATE TABLE IF NOT EXISTS admin_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  target_id TEXT,
  details_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_log_created ON admin_log(created_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
