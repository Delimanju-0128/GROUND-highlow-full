import { DEFAULT_SETTINGS } from './config.js';

export async function loadSettings(db) {
  const rows = await db.prepare('SELECT key, value FROM settings').all();
  const settings = {
    ...DEFAULT_SETTINGS,
    grade_coins: { ...DEFAULT_SETTINGS.grade_coins },
  };

  for (const row of rows.results || []) {
    try {
      const parsed = JSON.parse(row.value);
      if (row.key === 'grade_coins' && parsed && typeof parsed === 'object') {
        settings.grade_coins = { ...settings.grade_coins, ...parsed };
      } else if (row.key in settings) {
        settings[row.key] = parsed;
      }
    } catch {
      // ignore malformed setting
    }
  }
  return settings;
}

export async function saveSetting(db, key, value, nowMs = Date.now()) {
  await db
    .prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, JSON.stringify(value), nowMs)
    .run();
}

export async function getRawSetting(db, key) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  if (!row) return null;
  try {
    return JSON.parse(row.value);
  } catch {
    return null;
  }
}

export async function ensureAllowanceRow(db, studentId, nowMs = Date.now()) {
  await db
    .prepare(
      `INSERT OR IGNORE INTO allowances (student_id, extra_plays, main_plays_used, practice_plays_used, updated_at)
       VALUES (?, 0, 0, 0, ?)`
    )
    .bind(studentId, nowMs)
    .run();
  return db.prepare('SELECT * FROM allowances WHERE student_id = ?').bind(studentId).first();
}

export async function recordAdminLog(db, action, targetId = null, details = null, nowMs = Date.now()) {
  await db
    .prepare(
      `INSERT INTO admin_log (action, target_id, details_json, created_at)
       VALUES (?, ?, ?, ?)`
    )
    .bind(action, targetId, details ? JSON.stringify(details) : null, nowMs)
    .run();
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    },
  });
}

export async function parseJsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}
