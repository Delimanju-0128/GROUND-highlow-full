// Round-5 hardening regression tests: K6 (no unbound games) and K3 (no device hashes in admin responses).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { createAdminService } from '../workers/admin/src/admin-service.js';
import { createPlayerWorker } from '../workers/player/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');
const rFloat = (rank) => (rank - 2 + 0.01) / 13;

// Raw game service on purpose (no token-forwarding helper): these tests control the token themselves.
function createHarness() {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let nowMs = 1_700_000_000_000;
  const deps = { now: () => nowMs, rng: () => rFloat(8), itemRng: () => 0.5, jokerRng: () => 0.99 };
  return {
    db,
    deps,
    game: createGameService(db, deps),
    admin: createAdminService(db, { ADMIN_PASSWORD: 'test-only-pw' }, { now: () => nowMs }),
    advance: (ms) => (nowMs += ms),
    enter(studentNo, name = '테스터', extra = {}) {
      return this.game.createEntry({ grade: 3, classNo: 2, studentNo, name, entryCode: 'GROUND', ...extra });
    },
  };
}

// ---------- K6: a device-bound entry never starts without its own token ----------

test('K6: start with NO token or a WRONG token -> 403 DEVICE_MISMATCH; nothing is spent or created', async () => {
  const h = createHarness();
  const e = await h.enter(1);
  const entryId = e.body.entry.id;
  for (const [mode, opts] of [
    ['MAIN', undefined],
    ['MAIN', {}],
    ['MAIN', { deviceToken: undefined }],
    ['MAIN', { deviceToken: '' }],
    ['MAIN', { deviceToken: 'b'.repeat(32) }],
    ['MAIN', { deviceToken: e.body.deviceToken.toUpperCase() }],
    ['PRACTICE', {}],
    ['PRACTICE', { deviceToken: 'c'.repeat(32) }],
  ]) {
    const r = await h.game.startSession(entryId, mode, opts);
    assert.equal(r.status, 403, `${mode} ${JSON.stringify(opts)} -> ${r.status}`);
    assert.equal(r.body.code, 'DEVICE_MISMATCH');
    assert.equal(r.body.session, undefined);
  }
  const entry = await h.db.prepare('SELECT status, active_session_id FROM entries WHERE id = ?').bind(entryId).first();
  assert.deepEqual({ ...entry }, { status: 'WAITING', active_session_id: null });
  const allow = await h.db.prepare('SELECT practice_plays_used, main_plays_used FROM allowances WHERE student_id = ?').bind(e.body.entry.studentId).first();
  assert.deepEqual({ ...allow }, { practice_plays_used: 0, main_plays_used: 0 }, 'a refused start spends no play');
  assert.equal((await h.db.prepare('SELECT COUNT(*) c FROM sessions').first()).c, 0);
});

test('K6: the right token starts the game and the session carries the entry device binding', async () => {
  const h = createHarness();
  const e = await h.enter(2);
  const s = await h.game.startSession(e.body.entry.id, 'MAIN', { deviceToken: e.body.deviceToken });
  assert.equal(s.status, 200);
  const rows = await h.db
    .prepare('SELECT s.device_hash AS sh, e.device_hash AS eh FROM sessions s JOIN entries e ON e.id = s.entry_id WHERE s.id = ?')
    .bind(s.body.session.id)
    .first();
  assert.match(rows.sh, /^[a-f0-9]{64}$/);
  assert.equal(rows.sh, rows.eh);
  // every running game is device-bound: no session id alone resumes it
  assert.equal((await h.game.resume({ sessionId: s.body.session.id })).body.state, 'IN_PROGRESS_ELSEWHERE');
  const unbound = await h.db.prepare("SELECT COUNT(*) c FROM sessions WHERE device_hash IS NULL").first();
  assert.equal(unbound.c, 0);
});

test('K6 HTTP: start-main / start-practice without the x-device-token header -> 403', async () => {
  const h = createHarness();
  const worker = createPlayerWorker(h.deps);
  const env = { DB: h.db };
  const post = (p, body, token) =>
    worker.fetch(
      new Request(`http://local${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { 'x-device-token': token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env
    );
  const e = await (await post('/api/entry', { grade: 3, classNo: 2, studentNo: 3, name: '헤더', entryCode: 'GROUND' })).json();
  assert.equal((await post(`/api/entries/${e.entry.id}/start-main`)).status, 403);
  assert.equal((await post(`/api/entries/${e.entry.id}/start-practice`)).status, 403);
  assert.equal((await post(`/api/entries/${e.entry.id}/start-main`, null, e.deviceToken)).status, 200);
});

// ---------- K3: admin responses never carry device hashes ----------

test('K3: session detail, dashboard, records and CSV contain no device_hash / 64-hex values', async () => {
  const h = createHarness();
  const e = await h.enter(4, '피해자');
  await h.enter(4, '해커'); // DUPLICATE_ENTRY alert row
  const p = await h.game.startSession(e.body.entry.id, 'PRACTICE', { deviceToken: e.body.deviceToken });
  const m = await h.enter(5, '본게임');
  const ms = await h.game.startSession(m.body.entry.id, 'MAIN', { deviceToken: m.body.deviceToken });
  await h.game.beginSession(ms.body.session.id);
  h.advance(31_000);
  await h.game.syncSession(ms.body.session.id);

  const leaks = [];
  const check = (label, v) => {
    const t = typeof v === 'string' ? v : JSON.stringify(v);
    if (/device_hash|[a-f0-9]{64}/.test(t)) leaks.push(label);
  };
  for (const sid of [p.body.session.id, ms.body.session.id]) {
    const d = await h.admin.getSessionDetail(sid);
    assert.equal(d.status, 200);
    assert.equal('device_hash' in d.body.session, false);
    check(`detail ${sid}`, d.body);
  }
  check('dashboard', (await h.admin.getDashboard()).body);
  check('records', (await h.admin.getRecords({})).body);
  check('csv', (await h.admin.exportCsv()).csv);
  assert.deepEqual(leaks, []);
});
