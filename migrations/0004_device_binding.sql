-- GROUND 하이로우 v1.4 — 0004: device binding + who-holds-the-entry on alerts (R3-01, R3-03, R3-04)
-- entries.device_hash / sessions.device_hash: SHA-256 of the server-issued device token. Only the phone that
-- holds the token may re-use a live entry or resume an in-progress game (Q-05).
ALTER TABLE entries ADD COLUMN device_hash TEXT;
ALTER TABLE sessions ADD COLUMN device_hash TEXT;
-- DUPLICATE_ENTRY alerts remember exactly which entry was held and by whom, so staff can see the current
-- holder before releasing, and a stale alert can only ever release that one entry.
ALTER TABLE blocked_attempts ADD COLUMN entry_id TEXT;
ALTER TABLE blocked_attempts ADD COLUMN holder_display_name TEXT;
ALTER TABLE blocked_attempts ADD COLUMN holder_created_at INTEGER;
