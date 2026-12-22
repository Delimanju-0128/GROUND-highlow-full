-- GROUND 하이로우 v1.4 — 0002: one move row per (session_id, seq)
-- Concurrent duplicate requests (same seq fired twice) must never record a card draw twice.
-- 1) Remove historical duplicates (keep the earliest row) so the unique index can be created safely.
DELETE FROM moves
WHERE id NOT IN (SELECT MIN(id) FROM moves GROUP BY session_id, seq);

-- 2) Enforce uniqueness. logMove() uses INSERT OR IGNORE on top of this.
CREATE UNIQUE INDEX IF NOT EXISTS idx_moves_session_seq ON moves(session_id, seq);
