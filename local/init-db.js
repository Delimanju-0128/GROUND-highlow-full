import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from './d1-sqlite-adapter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const dbPath = process.env.DB_PATH || path.join(rootDir, 'data', 'ground-highlow.sqlite');
const migrationsDir = path.join(rootDir, 'migrations');

const d1 = createSqliteD1(dbPath);
applyMigrations(d1, migrationsDir);
d1.close();
console.log(`Initialized SQLite/D1 database at ${dbPath}`);
