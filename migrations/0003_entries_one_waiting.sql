-- GROUND 하이로우 v1.4 — 0003: at most one WAITING entry per student id
-- Parallel createEntry calls for the same id must not leave several WAITING entries (N-03).
-- 1) Keep only the newest WAITING entry per student; older duplicates become EXPIRED.
UPDATE entries
SET status = 'EXPIRED'
WHERE status = 'WAITING'
  AND rowid NOT IN (SELECT MAX(rowid) FROM entries WHERE status = 'WAITING' GROUP BY student_id);

-- 2) Partial UNIQUE index (SQLite / D1). createEntry treats a violation as "lost the race".
CREATE UNIQUE INDEX IF NOT EXISTS idx_entries_one_waiting ON entries(student_id) WHERE status = 'WAITING';
