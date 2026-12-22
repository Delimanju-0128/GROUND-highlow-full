// Round-4 regression tests: one or more per audit finding R3-01 .. R3-07 (device binding, release, allow).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { withDeviceTokens } from './helpers/device-client.js';
import { createAdminService } from '../workers/admin/src/admin-service.js';
import { createPlayerWorker } from '../workers/player/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');
const rFloat = (rank) => (rank - 2 + 0.01) / 13;

function createHarness() {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let nowMs = 1_700_000_000_000;
  const deps = { now: () => nowMs, rng: () => rFloat(8), itemRng: () => 0.5, jokerRng: () => 0.99 };
  const game = withDeviceTokens(createGameService(db, deps));
  const admin = createAdminService(db, { ADMIN_PASSWORD: 'test-only-pw' }, { now: () => nowMs });
  return {
    db,
    deps,
    game,
    admin,
    advance: (ms) => (nowMs += ms),
    enter(studentNo, name, extra = {}) {
      return game.createEntry({ grade: 2, classNo: 3, studentNo, name, entryCode: 'GROUND', ...extra });
    },
    async attempts(studentId) {
      const r = await db.prepare('SELECT * FROM blocked_attempts WHERE student_id = ? ORDER BY id').bind(studentId).all();
      return r.results || [];
    },
    async entryStatus(id) {
      return (await db.prepare('SELECT status FROM entries WHERE id = ?').bind(id).first())?.status;
    },
  };
}

// ---------- R3-01: same id + same name on another phone never gets the entry or the live MAIN ----------

test('R3-01: same id + same name from another phone -> 409 ENTRY_IN_USE, no entry id, no token', async () => {
  const h = createHarness();
  const victim = await h.enter(1, '김은주');
  assert.equal(victim.status, 200);
  assert.match(victim.body.deviceToken, /^[a-f0-9]{32}$/, 'server issues a device token with the entry');
  const atk = await h.enter(1, '김은주');
  assert.equal(atk.status, 409);
  assert.equal(atk.body.code, 'ENTRY_IN_USE');
  const leaked = JSON.stringify(atk.body);
  assert.ok(!leaked.includes(victim.body.entry.id) && !leaked.includes(victim.body.deviceToken), leaked);
  // the attacker's own (different) token does not help either
  const other = await h.enter(9, '공격자');
  assert.equal((await h.enter(1, '김은주', { deviceToken: other.body.deviceToken })).status, 409);
  // the victim's phone still gets its own entry back
  const mine = await h.enter(1, '김은주', { deviceToken: victim.body.deviceToken });
  assert.equal(mine.status, 200);
  assert.equal(mine.body.entry.id, victim.body.entry.id);
});

test('R3-01: a live MAIN resumes ONLY on the phone that started it (entry id alone hands over nothing)', async () => {
  const h = createHarness();
  const v = await h.enter(2, '박서연');
  const token = v.body.deviceToken;
  const start = await h.game.startSession(v.body.entry.id, 'MAIN', { deviceToken: token });
  assert.equal(start.status, 200);
  const sid = start.body.session.id;
  await h.game.beginSession(sid);

  // Someone holding just the entry id (or the entry id + a wrong token) gets no session data.
  for (const probe of [{ entryId: v.body.entry.id }, { entryId: v.body.entry.id, deviceToken: 'f'.repeat(32) }]) {
    const r = await h.game.resume(probe);
    assert.equal(r.body.state, 'IN_PROGRESS_ELSEWHERE');
    assert.equal(r.body.session, undefined);
    assert.ok(!JSON.stringify(r.body).includes(sid));
  }
  // Even the session id is not enough without the starting phone's token.
  assert.equal((await h.game.resume({ sessionId: sid })).body.state, 'IN_PROGRESS_ELSEWHERE');
  // The starting phone resumes with its session id or its entry id + token.
  assert.equal((await h.game.resume({ sessionId: sid, deviceToken: token })).body.state, 'GAME');
  const back = await h.game.resume({ entryId: v.body.entry.id, deviceToken: token });
  assert.equal(back.body.state, 'GAME');
  assert.equal(back.body.session.id, sid);
});

test('R3-01: starting a game with a different device token than the entry was issued to -> 403', async () => {
  const h = createHarness();
  const v = await h.enter(3, '이도윤');
  const r = await h.game.startSession(v.body.entry.id, 'MAIN', { deviceToken: 'a'.repeat(32) });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'DEVICE_MISMATCH');
  assert.equal(await h.entryStatus(v.body.entry.id), 'WAITING');
  const ok = await h.game.startSession(v.body.entry.id, 'MAIN', { deviceToken: v.body.deviceToken });
  assert.equal(ok.status, 200);
});

test('R3-01: the starting phone re-submitting the form mid-MAIN goes back to its game; others stay blocked', async () => {
  const h = createHarness();
  const v = await h.enter(4, '최하준');
  const s = await h.game.startSession(v.body.entry.id, 'MAIN', { deviceToken: v.body.deviceToken });
  await h.game.beginSession(s.body.session.id);
  const again = await h.enter(4, '최하준', { deviceToken: v.body.deviceToken });
  assert.equal(again.status, 200);
  assert.equal(again.body.state, 'GAME');
  assert.equal(again.body.session.id, s.body.session.id);
  const atk = await h.enter(4, '최하준');
  assert.equal(atk.status, 409);
  assert.equal(atk.body.code, 'MAIN_IN_PROGRESS');
  assert.equal(atk.body.session, undefined);
});

test('R3-01 HTTP: the player worker passes x-device-token to entry / start / resume', async () => {
  const h = createHarness();
  const worker = createPlayerWorker(h.deps);
  const env = { DB: h.db };
  const call = (p, { method = 'GET', body, token } = {}) =>
    worker.fetch(
      new Request(`http://local${p}`, {
        method,
        headers: { 'content-type': 'application/json', ...(token ? { 'x-device-token': token } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      }),
      env
    );
  const form = { grade: 2, classNo: 3, studentNo: 5, name: '정민지', entryCode: 'GROUND' };
  const e = await (await call('/api/entry', { method: 'POST', body: form })).json();
  const token = e.deviceToken;
  assert.match(token, /^[a-f0-9]{32}$/);
  assert.equal((await call('/api/entry', { method: 'POST', body: form })).status, 409, 'other phone, same name');
  const again = await call('/api/entry', { method: 'POST', body: form, token });
  assert.equal(again.status, 200, 'same phone via header');
  const start = await (await call(`/api/entries/${e.entry.id}/start-main`, { method: 'POST', token })).json();
  assert.equal(start.ok, true);
  const atk = await (await call(`/api/resume?entryId=${e.entry.id}`)).json();
  assert.equal(atk.state, 'IN_PROGRESS_ELSEWHERE');
  const mine = await (await call(`/api/resume?entryId=${e.entry.id}&sessionId=${start.session.id}`, { token })).json();
  assert.equal(mine.state, 'GAME');
});

// ---------- R3-02: a refused second phone always leaves a trace for staff ----------

test('R3-02: same-name second phone is recorded as a DUPLICATE_ENTRY alert on the dashboard', async () => {
  const h = createHarness();
  const v = await h.enter(6, '한지우');
  await h.enter(6, '한지우');
  const dash = (await h.admin.getDashboard()).body.blockedAttempts;
  const row = dash.find((b) => b.student_id === v.body.entry.studentId);
  assert.ok(row, 'alert must be visible');
  assert.equal(row.reason, 'DUPLICATE_ENTRY');
});

// ---------- R3-03: the alert shows who holds the entry (name + entry time) ----------

test('R3-03: alert stores the held entry id, holder name and entry time (not leaked to the requester)', async () => {
  const h = createHarness();
  const v = await h.enter(7, '피해자');
  h.advance(5_000);
  const atk = await h.enter(7, '해커');
  const [row] = await h.attempts(v.body.entry.studentId);
  assert.equal(row.entry_id, v.body.entry.id);
  assert.equal(row.holder_display_name, v.body.entry.displayName);
  assert.equal(row.holder_created_at, v.body.entry.expiresAt - 30 * 60 * 1000);
  assert.equal(row.display_name, `${v.body.entry.studentId}_해커`);
  assert.ok(!JSON.stringify(atk.body).includes('피해자'));
});

test('R3-03: admin row shows "현재 입장" holder line and release goes through a confirm modal', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '../workers/admin/public/admin.js'), 'utf8');
  assert.match(js, /현재 입장: <strong>\$\{escapeHtml\(b\.holder_display_name\)\}<\/strong>/);
  assert.match(js, /function openReleaseConfirmModal/);
  assert.match(js, /if \(act === 'release'\) \{\s*openReleaseConfirmModal\(b, row\);/);
});

// ---------- R3-04: release only ever touches the one entry the alert was about ----------

test('R3-04: a stale alert never releases a later, unrelated entry of the same student id', async () => {
  const h = createHarness();
  const v = await h.enter(8, '피해자');
  await h.enter(8, '해커');
  const [row] = await h.attempts(v.body.entry.studentId);
  h.advance(31 * 60 * 1000); // held entry expires
  const legit = await h.enter(8, '피해자');
  assert.equal(legit.status, 200);
  const rel = await h.admin.releaseWaitingEntry(String(row.id));
  assert.equal(rel.status, 409);
  assert.equal(rel.body.code, 'ALREADY_GONE');
  assert.equal(await h.entryStatus(legit.body.entry.id), 'WAITING');
});

test('R3-04: release expires exactly the held entry id and logs holder + requester', async () => {
  const h = createHarness();
  const v = await h.enter(10, '피해자');
  await h.enter(10, '해커');
  const [row] = await h.attempts(v.body.entry.studentId);
  const rel = await h.admin.releaseWaitingEntry(String(row.id));
  assert.equal(rel.status, 200);
  assert.equal(await h.entryStatus(v.body.entry.id), 'EXPIRED');
  const log = await h.db.prepare("SELECT details_json FROM admin_log WHERE action = 'RELEASE_WAITING_ENTRY'").first();
  const detail = JSON.parse(log?.details_json || '{}');
  assert.equal(detail.entry_id, v.body.entry.id);
  assert.equal(detail.holder, v.body.entry.displayName);
});

// ---------- R3-05: nothing released -> 409 and the alert stays open ----------

test('R3-05: holder is mid-practice -> 409 NOTHING_TO_RELEASE, alert stays open, release works after practice', async () => {
  const h = createHarness();
  const v = await h.enter(11, '피해자');
  const p = await h.game.startSession(v.body.entry.id, 'PRACTICE');
  await h.game.beginSession(p.body.session.id);
  await h.enter(11, '새폰');
  const [row] = await h.attempts(v.body.entry.studentId);
  const rel = await h.admin.releaseWaitingEntry(String(row.id));
  assert.equal(rel.status, 409);
  assert.equal(rel.body.code, 'NOTHING_TO_RELEASE');
  const after = (await h.attempts(v.body.entry.studentId))[0];
  assert.equal(after.resolved, 0, 'alert must stay open');
  // practice ends -> entry back to WAITING -> release now works
  h.advance(31_000);
  await h.game.syncSession(p.body.session.id);
  assert.equal(await h.entryStatus(v.body.entry.id), 'WAITING');
  assert.equal((await h.admin.releaseWaitingEntry(String(row.id))).status, 200);
});

// ---------- R3-06: same phone mid-practice re-submits -> back to its practice game ----------

test('R3-06: same phone re-submitting mid-practice gets state GAME with its practice session', async () => {
  const h = createHarness();
  const v = await h.enter(12, '본인');
  const p = await h.game.startSession(v.body.entry.id, 'PRACTICE', { deviceToken: v.body.deviceToken });
  await h.game.beginSession(p.body.session.id);
  for (const proof of [{ deviceToken: v.body.deviceToken }, { currentEntryId: v.body.entry.id }]) {
    const again = await h.enter(12, '본인', proof);
    assert.equal(again.status, 200);
    assert.equal(again.body.state, 'GAME');
    assert.equal(again.body.session.id, p.body.session.id);
    assert.equal(again.body.session.mode, 'PRACTICE');
  }
  // after the practice times out the same phone is back in a working waiting room
  h.advance(31_000);
  const later = await h.enter(12, '본인', { deviceToken: v.body.deviceToken });
  assert.equal(later.body.state, 'WAITING');
  assert.equal(later.body.entry.status, 'WAITING');
  assert.equal((await h.game.startSession(later.body.entry.id, 'PRACTICE', { deviceToken: v.body.deviceToken })).status, 200);
});

test('R3-06 client: entry reply with state GAME goes straight to the game screen', () => {
  const js = fs.readFileSync(path.resolve(__dirname, '../workers/player/public/app.js'), 'utf8');
  assert.match(js, /if \(data\.state === 'GAME' && data\.session\) \{\s*\/\/ Same phone re-submitted mid-game/);
  assert.match(js, /'x-device-token': deviceToken/);
  assert.match(js, /data\.state === 'IN_PROGRESS_ELSEWHERE'/);
});

// ---------- R3-07: allowing a never-played student says "not needed" ----------

test('R3-07: allow on a never-played student -> 409 NOT_NEEDED (not "already allowed")', async () => {
  const h = createHarness();
  const r = await h.admin.allowExtraPlay('20399');
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'NOT_NEEDED');
  assert.ok(!/이미 추가/.test(r.body.message), r.body.message);
  const js = fs.readFileSync(path.resolve(__dirname, '../workers/admin/public/admin.js'), 'utf8');
  assert.match(js, /showOpsNotice\(data\)/, 'staff see the server answer');
});

// ---------- migration runner: 0004 ALTERs run once, re-running is safe ----------

test('Local migrations are tracked: applying twice is safe and 0004 columns exist', () => {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  applyMigrations(db, migrationsDir);
  const cols = (t) => db._sqlite.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  assert.ok(cols('entries').includes('device_hash'));
  assert.ok(cols('sessions').includes('device_hash'));
  for (const c of ['entry_id', 'holder_display_name', 'holder_created_at']) assert.ok(cols('blocked_attempts').includes(c), c);
  const applied = db._sqlite.prepare('SELECT name FROM _local_migrations ORDER BY name').all().map((r) => r.name);
  assert.deepEqual(applied, fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort());
});

// ---------- Recovery: a real student who changed phones / cleared site data gets back in via staff release ----------

test('Recovery: new phone (no token, no entry id) -> 409 -> staff release -> same student enters, plays MAIN; old phone is locked out', async () => {
  const h = createHarness();
  const oldPhone = await h.enter(13, '김진짜');
  const oldToken = oldPhone.body.deviceToken;

  // Same student on a new phone (or after clearing cookies/localStorage): no proof of the old phone.
  const blocked = await h.enter(13, '김진짜');
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, 'ENTRY_IN_USE');

  // Staff checks the guest in front of them against the holder shown on the row, then releases.
  const [row] = await h.attempts(oldPhone.body.entry.studentId);
  assert.equal(row.holder_display_name, oldPhone.body.entry.displayName);
  assert.equal((await h.admin.releaseWaitingEntry(String(row.id))).status, 200);

  // The new phone enters again and gets its own fresh entry + device token.
  const fresh = await h.enter(13, '김진짜');
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.body.entry.id, oldPhone.body.entry.id);
  assert.match(fresh.body.deviceToken, /^[a-f0-9]{32}$/);
  assert.notEqual(fresh.body.deviceToken, oldToken);

  // Practice + main keep working on the new phone (allowances carry over, nothing was spent).
  const start = await h.game.startSession(fresh.body.entry.id, 'MAIN', { deviceToken: fresh.body.deviceToken });
  assert.equal(start.status, 200);
  assert.equal((await h.game.resume({ entryId: fresh.body.entry.id, deviceToken: fresh.body.deviceToken })).body.state, 'GAME');

  // The old phone can neither re-use its released entry nor take over the new game.
  assert.equal((await h.game.startSession(oldPhone.body.entry.id, 'MAIN', { deviceToken: oldToken })).status >= 400, true);
  const oldResume = await h.game.resume({ entryId: fresh.body.entry.id, deviceToken: oldToken });
  assert.equal(oldResume.body.state, 'IN_PROGRESS_ELSEWHERE');
  assert.equal((await h.enter(13, '김진짜', { deviceToken: oldToken })).body.code, 'MAIN_IN_PROGRESS');
});
