// Round-3 regression tests: one per audit finding N-01 .. N-08 plus mobile static checks.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { withDeviceTokens } from './helpers/device-client.js';
import { createAdminService } from '../workers/admin/src/admin-service.js';
import { confirmCodeOf, generateId } from '../shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const migrationsDir = path.join(root, 'migrations');
const rFloat = (rank) => (rank - 2 + 0.01) / 13;

// Optional hook runs right before the finalize UPDATE, simulating an action that commits first.
function createHarness({ beforeFinalize } = {}) {
  const raw = createSqliteD1(':memory:');
  applyMigrations(raw, migrationsDir);
  let hook = beforeFinalize || null;
  const db = new Proxy(raw, {
    get(target, prop) {
      if (prop !== 'prepare') return target[prop];
      return (sql) => {
        const stmt = target.prepare(sql);
        if (!hook || !/SET status = 'FINISHED', ended_at/.test(sql)) return stmt;
        const wrap = (s) => ({
          ...s,
          bind: (...args) => wrap(s.bind(...args)),
          run: async () => {
            const h = hook;
            hook = null;
            await h(raw);
            return s.run();
          },
          first: s.first?.bind(s),
          all: s.all?.bind(s),
        });
        return wrap(stmt);
      };
    },
  });
  let nowMs = 1_700_000_000_000;
  const game = withDeviceTokens(createGameService(db, {
    now: () => nowMs,
    rng: () => rFloat(8),
    itemRng: () => 0.5,
    jokerRng: () => 0.99,
  }));
  const admin = createAdminService(raw, { ADMIN_PASSWORD: 'test-only-pw' }, { now: () => nowMs });
  return {
    db: raw,
    game,
    admin,
    advance: (ms) => (nowMs += ms),
    now: () => nowMs,
    enter(studentNo = 1, name = '테스터', extra = {}) {
      return game.createEntry({ grade: 1, classNo: 1, studentNo, name, entryCode: 'GROUND', ...extra });
    },
    async playMainToEnd(studentNo = 1, name = '테스터') {
      const e = await this.enter(studentNo, name);
      const s = await game.startSession(e.body.entry.id, 'MAIN');
      const sid = s.body.session.id;
      await game.beginSession(sid);
      nowMs += 31_000;
      await game.syncSession(sid);
      return { entry: e.body.entry, sid };
    },
    async waitingCount(studentId) {
      const r = await raw
        .prepare("SELECT COUNT(*) c FROM entries WHERE student_id = ? AND status = 'WAITING'")
        .bind(studentId)
        .first();
      return r.c;
    },
    async openAttempts(studentId) {
      const r = await raw
        .prepare('SELECT id, reason FROM blocked_attempts WHERE student_id = ? AND resolved = 0 ORDER BY id')
        .bind(studentId)
        .all();
      return r.results || [];
    },
  };
}

// ---------- N-01: a WAITING entry cannot be taken over by re-typing the student id ----------

test('N-01: different name on a WAITING id -> 409 ENTRY_IN_USE, victim keeps the entry and can start MAIN', async () => {
  const h = createHarness();
  const victim = await h.enter(5, '김진짜');
  assert.equal(victim.status, 200);
  const sidStudent = victim.body.entry.studentId;

  const attacker = await h.enter(5, '이가짜');
  assert.equal(attacker.status, 409);
  assert.equal(attacker.body.code, 'ENTRY_IN_USE');
  assert.equal(attacker.body.entry, undefined, 'no entry id leaks to the second device');

  const row = await h.db.prepare('SELECT status FROM entries WHERE id = ?').bind(victim.body.entry.id).first();
  assert.equal(row.status, 'WAITING');
  const start = await h.game.startSession(victim.body.entry.id, 'MAIN');
  assert.equal(start.status, 200, 'victim can still start their own main game');

  const open = await h.openAttempts(sidStudent);
  assert.deepEqual(open.map((a) => a.reason), ['DUPLICATE_ENTRY']);
});

test('N-01 (+R3-01): only the same device gets the SAME entry back; the same name elsewhere is refused', async () => {
  const h = createHarness();
  const first = await h.enter(6, '박본인');
  const again = await h.enter(6, '박본인', { deviceToken: first.body.deviceToken });
  assert.equal(again.status, 200);
  assert.equal(again.body.reused, true);
  assert.equal(again.body.entry.id, first.body.entry.id);
  // Same id + same name, but no proof of being that phone -> refused (R3-01).
  assert.equal((await h.enter(6, '박본인')).status, 409);

  // Typo-fixed name from the same phone: still the same entry (device proves ownership).
  const sameDevice = await h.enter(6, '박본닌', { currentEntryId: first.body.entry.id });
  assert.equal(sameDevice.status, 200);
  assert.equal(sameDevice.body.entry.id, first.body.entry.id);
  assert.equal(await h.waitingCount(first.body.entry.studentId), 1);

  // A forged / foreign currentEntryId with a different name does not help.
  const forged = await h.enter(6, '최남', { currentEntryId: 'ent_not_mine' });
  assert.equal(forged.status, 409);
});

test('N-01: an IN_PRACTICE entry also refuses a different name', async () => {
  const h = createHarness();
  const e = await h.enter(7, '정연습');
  const p = await h.game.startSession(e.body.entry.id, 'PRACTICE');
  assert.equal(p.status, 200);
  const other = await h.enter(7, '남다름');
  assert.equal(other.status, 409);
  assert.equal(other.body.code, 'ENTRY_IN_USE');
});

test('N-01: staff "대기 해제" releases the held WAITING entry so the real student can enter again', async () => {
  const h = createHarness();
  const old = await h.enter(8, '한예전');
  const studentId = old.body.entry.studentId;
  assert.equal((await h.enter(8, '한새폰')).status, 409);
  const [attempt] = await h.openAttempts(studentId);

  const rel = await h.admin.releaseWaitingEntry(String(attempt.id));
  assert.equal(rel.status, 200);
  assert.equal(rel.body.released, 1);
  assert.equal((await h.admin.releaseWaitingEntry(String(attempt.id))).status, 409, 'second release is a no-op');
  assert.equal((await h.game.startSession(old.body.entry.id, 'MAIN')).status >= 400, true, 'old entry is dead');

  const fresh = await h.enter(8, '한새폰');
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.body.entry.id, old.body.entry.id);

  // release only works on DUPLICATE_ENTRY rows
  const log = await h.db.prepare("SELECT COUNT(*) c FROM admin_log WHERE action = 'RELEASE_WAITING_ENTRY'").first();
  assert.equal(log.c, 1);
  assert.equal((await h.admin.releaseWaitingEntry('abc')).status, 400);
});

// ---------- N-02: double "1회 더 허용" never stacks ----------

test('N-02: two parallel allow requests -> extra_plays = 1, the loser gets 409 ALREADY_ALLOWED', async () => {
  const h = createHarness();
  const { entry } = await h.playMainToEnd(9, '오허용');
  const sid = entry.studentId;
  const [a, b] = await Promise.all([h.admin.allowExtraPlay(sid), h.admin.allowExtraPlay(sid)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  const loser = a.status === 409 ? a : b;
  assert.equal(loser.body.code, 'ALREADY_ALLOWED');
  const allow = await h.db.prepare('SELECT extra_plays FROM allowances WHERE student_id = ?').bind(sid).first();
  assert.equal(allow.extra_plays, 1);
  // Serial third tap is refused too.
  assert.equal((await h.admin.allowExtraPlay(sid)).status, 409);
  const logs = await h.db.prepare("SELECT COUNT(*) c FROM admin_log WHERE action = 'ALLOW_EXTRA_PLAY'").first();
  assert.equal(logs.c, 1);
});

// ---------- N-03: one WAITING row per student, even under parallel entry ----------

test('N-03: five parallel entries for one id leave exactly one WAITING row', async () => {
  const h = createHarness();
  const results = await Promise.all(Array.from({ length: 5 }, () => h.enter(10, '동시')));
  const ok = results.filter((r) => r.status === 200);
  assert.equal(ok.length, 1, 'exactly one phone gets the entry');
  assert.ok(results.filter((r) => r.status !== 200).every((r) => r.status === 409 && r.body.code === 'ENTRY_IN_USE'));
  assert.equal(await h.waitingCount(ok[0].body.entry.studentId), 1);
});

test('N-03: partial UNIQUE index rejects a second WAITING row at the DB level', async () => {
  const h = createHarness();
  const e = await h.enter(11, '인덱스');
  const ins = () =>
    h.db
      .prepare(
        `INSERT INTO entries (id, student_id, grade, class_no, student_no, name, display_name, status, created_at, expires_at, updated_at)
         VALUES (?, ?, 1, 1, 11, 'x', 'x', 'WAITING', 0, 9999999999999, 0)`
      )
      .bind(generateId('ent'), e.body.entry.studentId)
      .run();
  await assert.rejects(ins);
});

test('N-03: migration 0003 expires pre-existing duplicate WAITING rows, keeping the newest', async () => {
  const db = createSqliteD1(':memory:');
  for (const f of ['0001_init.sql', '0002_moves_unique.sql']) {
    await db.exec(fs.readFileSync(path.join(migrationsDir, f), 'utf8'));
  }
  for (let i = 0; i < 3; i++) {
    await db
      .prepare(
        `INSERT INTO entries (id, student_id, grade, class_no, student_no, name, display_name, status, created_at, expires_at, updated_at)
         VALUES (?, '10112', 1, 1, 12, 'n', 'n', 'WAITING', ?, 9999999999999, 0)`
      )
      .bind(`ent_dup${i}`, i)
      .run();
  }
  await db.exec(fs.readFileSync(path.join(migrationsDir, '0003_entries_one_waiting.sql'), 'utf8'));
  const rows = (await db.prepare("SELECT id FROM entries WHERE status = 'WAITING'").all()).results;
  assert.deepEqual(rows.map((r) => r.id), ['ent_dup2']);
});

// ---------- N-04: allowing an extra play keeps hijack alerts open ----------

test('N-04: "1회 더 허용" resolves ALREADY_PLAYED only; the MAIN_IN_PROGRESS alert stays open', async () => {
  const h = createHarness();
  const e = await h.enter(13, '경고');
  const studentId = e.body.entry.studentId;
  const s = await h.game.startSession(e.body.entry.id, 'MAIN');
  await h.game.beginSession(s.body.session.id);
  const hijack = await h.enter(13, '경고');
  assert.equal(hijack.status, 409);
  assert.equal(hijack.body.code, 'MAIN_IN_PROGRESS');

  h.advance(31_000);
  await h.game.syncSession(s.body.session.id);
  const replay = await h.enter(13, '경고');
  assert.equal(replay.body.code, 'ALREADY_PLAYED');
  assert.deepEqual((await h.openAttempts(studentId)).map((a) => a.reason), ['MAIN_IN_PROGRESS', 'ALREADY_PLAYED']);

  assert.equal((await h.admin.allowExtraPlay(studentId)).status, 200);
  assert.deepEqual((await h.openAttempts(studentId)).map((a) => a.reason), ['MAIN_IN_PROGRESS']);
});

// ---------- N-05: finishSession never says timedOut with an ACTIVE session ----------

async function startedMain(h, studentNo) {
  const e = await h.enter(studentNo, '시간');
  const s = await h.game.startSession(e.body.entry.id, 'MAIN');
  await h.game.beginSession(s.body.session.id);
  return s.body.session.id;
}

test('N-05: finalize loses to an action that ADDED time -> timedOut false, session still ACTIVE', async () => {
  let sid;
  const h = createHarness({
    beforeFinalize: async (db) => {
      // A battery use committed first: +10s and a new seq.
      const row = await db.prepare('SELECT state_json, last_seq FROM sessions WHERE id = ?').bind(sid).first();
      const st = JSON.parse(row.state_json);
      st.clock.remainingMs = 10_000;
      st.clock.lastTickAt = h.now();
      await db
        .prepare('UPDATE sessions SET state_json = ?, last_seq = ? WHERE id = ?')
        .bind(JSON.stringify(st), row.last_seq + 1, sid)
        .run();
    },
  });
  sid = await startedMain(h, 14);
  h.advance(30_500);
  const res = await h.game.finishSession(sid);
  assert.equal(res.status, 200);
  assert.equal(res.body.timedOut, false);
  assert.equal(res.body.notFinishedYet, true);
  assert.equal(res.body.session.status, 'ACTIVE');
});

test('N-05: finalize loses to a grace PREDICT -> re-check finalizes; timedOut only with FINISHED', async () => {
  let sid;
  let fired = 0;
  const h = createHarness({
    beforeFinalize: async (db) => {
      fired += 1;
      await db.prepare('UPDATE sessions SET last_seq = last_seq + 1 WHERE id = ?').bind(sid).run();
    },
  });
  sid = await startedMain(h, 15);
  h.advance(30_500);
  const res = await h.game.finishSession(sid);
  assert.equal(res.status, 200);
  assert.equal(fired, 1, 'the first finalize really lost its CAS');
  assert.equal(res.body.timedOut, true);
  assert.equal(res.body.session.status, 'FINISHED');
});

// ---------- N-06: confirm code is not pinned to a leading "4" ----------

test('N-06: confirm codes use random hex (first char varies, not the UUID version nibble)', () => {
  const firsts = new Set();
  for (let i = 0; i < 200; i++) {
    const code = confirmCodeOf(generateId('main'));
    assert.match(code, /^[0-9A-F]{4}$/);
    firsts.add(code[0]);
  }
  assert.ok(firsts.size >= 8, `first chars seen: ${[...firsts].join('')}`);
  assert.equal(confirmCodeOf('main_abcd1234ef56789a'), 'ABCD');
});

// ---------- N-07: lost cancel race is 409 like pay/undo ----------

test('N-07: two parallel cancels -> [200, 409 STATUS_CHANGED]; cancelling a cancelled payout stays 400', async () => {
  const h = createHarness();
  const e = await h.enter(16, '취소');
  const s = await h.game.startSession(e.body.entry.id, 'MAIN');
  const sid = s.body.session.id;
  await h.game.beginSession(sid);
  await h.db.prepare('UPDATE sessions SET vault = 900 WHERE id = ?').bind(sid).run();
  h.advance(31_000);
  await h.game.syncSession(sid);
  const p = (await h.admin.getDashboard()).body.pendingPayouts[0];
  const [a, b] = await Promise.all([h.admin.cancelPayout(p.id, '사유1'), h.admin.cancelPayout(p.id, '사유2')]);
  assert.deepEqual([a.status, b.status].sort(), [200, 409]);
  assert.equal((a.status === 409 ? a : b).body.code, 'STATUS_CHANGED');
  assert.equal((await h.admin.cancelPayout(p.id, '사유3')).status, 400);
});

// ---------- N-08 + mobile leftovers: static checks ----------

const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('N-08: prototype blocked modal has no self-reset button', () => {
  const proto = read('prototype/index.html');
  assert.ok(!proto.includes('이 학번 기록 초기화'), 'self-reset label must be gone');
});

test('Mobile: vault label + HIGH/LOW previews never wrap; info labels and slot names are 16px', () => {
  for (const file of ['workers/player/public/styles.css', 'prototype/index.html']) {
    const css = read(file);
    assert.match(css, /\.prop-label\s*\{[^}]*white-space:\s*nowrap/, `${file}: vault label nowrap`);
    assert.match(css, /\.ctrl-sub\s*\{[^}]*white-space:\s*nowrap/, `${file}: preview nowrap`);
    assert.match(css, /\.badge-gold,\s*\.badge-crimson,\s*\.pot-frame-label,\s*\.item-slot \.slot-name\s*\{\s*font-size:\s*16px/, `${file}: 16px labels`);
    assert.match(css, /\.item-slot\s*\{\s*min-height:\s*56px/, `${file}: 56px slots`);
  }
  assert.match(read('workers/player/public/app.js'), /SLOT_SHORT_NAMES\[itemId\]/);
  assert.match(read('prototype/index.html'), /SLOT_SHORT_NAMES\[itemId\]/);
});
