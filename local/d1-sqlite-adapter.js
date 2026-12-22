import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Cloudflare D1-compatible adapter backed by Node built-in `node:sqlite`.
 * Lets the exact same Cloudflare Worker code run locally and in automated tests.
 */
export function createSqliteD1(dbPath = ':memory:') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  function makePrepared(sql, boundParams = []) {
    return {
      bind(...params) {
        return makePrepared(sql, params);
      },
      async first(colName) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...boundParams);
        if (!row) return null;
        if (colName) return row[colName] ?? null;
        return { ...row };
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const rows = stmt.all(...boundParams).map((r) => ({ ...r }));
        return { success: true, results: rows, meta: {} };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const res = stmt.run(...boundParams);
        return {
          success: true,
          meta: {
            changes: Number(res.changes ?? 0),
            last_row_id: Number(res.lastInsertRowid ?? 0),
          },
        };
      },
    };
  }

  return {
    prepare(sql) {
      return makePrepared(sql);
    },
    async exec(sql) {
      sqlite.exec(sql);
      return { count: 1 };
    },
    async batch(statements) {
      const results = [];
      sqlite.exec('BEGIN IMMEDIATE');
      try {
        for (const s of statements) {
          results.push(await s.run());
        }
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    close() {
      sqlite.close();
    },
    _sqlite: sqlite,
  };
}

// Applies each migrations/*.sql file once, in order, and records it (like wrangler's d1_migrations table),
// so non-idempotent statements such as ALTER TABLE ADD COLUMN (0004) are safe across restarts.
// Files 0001~0003 are idempotent, so a DB created before this tracking existed simply re-runs them once.
export function applyMigrations(d1, migrationsDir) {
  const sqlite = d1._sqlite;
  sqlite.exec('CREATE TABLE IF NOT EXISTS _local_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)');
  const applied = new Set(sqlite.prepare('SELECT name FROM _local_migrations').all().map((r) => r.name));
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    sqlite.exec('BEGIN');
    try {
      sqlite.exec(sql);
      sqlite.prepare('INSERT INTO _local_migrations (name, applied_at) VALUES (?, ?)').run(file, Date.now());
      sqlite.exec('COMMIT');
    } catch (err) {
      sqlite.exec('ROLLBACK');
      throw err;
    }
  }
}
