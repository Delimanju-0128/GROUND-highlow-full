// Round-2B regression tests: CAS locking, session-hijack block, store/joker/phone rules, admin races.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { withDeviceTokens } from './helpers/device-client.js';
import { createAdminService } from '../workers/admin/src/admin-service.js';
import { confirmCodeOf } from '../shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');
const rFloat = (rank) => (rank - 2 + 0.01) / 13;

function createHarness() {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let nowMs = 1_700_000_000_000;
  let cards = [];
  let items = [];
  let jokers = [];
  const game = withDeviceTokens(createGameService(db, {
    now: () => nowMs,
    rng: () => (cards.length ? cards.shift() : rFloat(8)),
    itemRng: () => (items.length ? items.shift() : 0.5),
    jokerRng: () => (jokers.length ? jokers.shift() : 0.99),
  }));
  const admin = createAdminService(db, { ADMIN_PASSWORD: 'test-only-pw' }, { now: () => nowMs });
  return {
    db,
    game,
    admin,
    advance: (ms) => (nowMs += ms),
    setCards: (a) => (cards = [...a]),
    setItems: (a) => (items = [...a]),
    setJokers: (a) => (jokers = [...a]),
    async enter(studentNo = 1, name = '테스터') {
      return game.createEntry({ grade: 1, classNo: 1, studentNo, name, entryCode: 'GROUND' });
    },
    async startMain({ studentNo = 1, tickets = 100, vault = 0, inventory = null } = {}) {
      const e = await this.enter(studentNo);
      this.lastDeviceToken = e.body.deviceToken;
      const s = await game.startSession(e.body.entry.id, 'MAIN');
      const sid = s.body.session.id;
      await game.beginSession(sid);
      await db.prepare('UPDATE sessions SET tickets = ?, vault = ? WHERE id = ?').bind(tickets, vault, sid).run();
      if (inventory) await this.patchState(sid, (st) => (st.inventory = inventory));
      return sid;
    },
    async patchState(sid, fn) {
      const row = await db.prepare('SELECT state_json FROM sessions WHERE id = ?').bind(sid).first();
      const st = JSON.parse(row.state_json);
      fn(st);
      await db.prepare('UPDATE sessions SET state_json = ? WHERE id = ?').bind(JSON.stringify(st), sid).run();
    },
  };
}

test('CAS: same seq twice in parallel records exactly one move; second reply is deduped', async () => {
  const h = createHarness();
  const sid = await h.startMain();
  h.setCards([rFloat(12), 0.1, rFloat(3), 0.1]);
  const [a, b] = await Promise.all([
    h.game.handleAction(sid, 'PREDICT', { seq: 7, choice: 'HIGH' }),
    h.game.handleAction(sid, 'PREDICT', { seq: 7, choice: 'HIGH' }),
  ]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.ok(a.body.deduped || b.body.deduped, 'one of the two must be a dedupe reply');
  const c = await h.db.prepare("SELECT COUNT(*) c FROM moves WHERE session_id = ? AND move_type = 'PREDICT'").bind(sid).first();
  assert.equal(c.c, 1);
});

test('CAS: two different-seq item uses in parallel -> one 200, the other 409 CONFLICT with a fresh session', async () => {
  const h = createHarness();
  const sid = await h.startMain({ inventory: ['lottery', 'battery'] });
  const [a, b] = await Promise.all([
    h.game.handleAction(sid, 'ITEM_USE', { seq: 1, slotIndex: 0 }),
    h.game.handleAction(sid, 'ITEM_USE', { seq: 2, slotIndex: 1 }),
  ]);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = a.status === 409 ? a : b;
  assert.equal(loser.body.code, 'CONFLICT');
  assert.ok(loser.body.session, '409 must carry the authoritative session for resync');
  const winner = a.status === 200 ? a : b;
  const row = await h.db.prepare('SELECT vault, state_json FROM sessions WHERE id = ?').bind(sid).first();
  if (winner.body.effect.itemId === 'lottery') assert.equal(row.vault, winner.body.effect.reward);
  assert.equal(JSON.parse(row.state_json).inventory.length, 1);
});

test('CAS: finalize bumps last_seq; an action racing the timeout cannot overwrite a FINISHED vault', async () => {
  const h = createHarness();
  const sid = await h.startMain({ vault: 300 });
  h.setCards([rFloat(12), 0.1]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  h.advance(30_200);
  await Promise.all([h.game.handleAction(sid, 'CASHOUT', { seq: 2 }), h.game.syncSession(sid)]);
  const row = await h.db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sid).first();
  const pay = await h.db.prepare('SELECT final_score FROM payouts WHERE session_id = ?').bind(sid).first();
  assert.equal(row.status, 'FINISHED');
  assert.equal(row.vault, row.final_score);
  assert.equal(pay.final_score, row.final_score);
  // a late action after finish is a no-op
  const late = await h.game.handleAction(sid, 'CASHOUT', { seq: 99 });
  assert.equal(late.body.timedOut, true);
  const after = await h.db.prepare('SELECT vault FROM sessions WHERE id = ?').bind(sid).first();
  assert.equal(after.vault, row.final_score);
});

test('moves(session_id, seq) is UNIQUE (migration 0002)', async () => {
  const h = createHarness();
  const sid = await h.startMain();
  await h.db
    .prepare("INSERT INTO moves (session_id, seq, move_type, created_at) VALUES (?, 500, 'X', 0)")
    .bind(sid)
    .run();
  await assert.rejects(
    h.db.prepare("INSERT INTO moves (session_id, seq, move_type, created_at) VALUES (?, 500, 'Y', 0)").bind(sid).run()
  );
});

test('Re-typing a student id during a live MAIN game returns 409 MAIN_IN_PROGRESS without session data', async () => {
  const h = createHarness();
  const sid = await h.startMain({ studentNo: 7 });
  const atk = await h.enter(7, '침입자');
  assert.equal(atk.status, 409);
  assert.equal(atk.body.code, 'MAIN_IN_PROGRESS');
  assert.ok(!JSON.stringify(atk.body).includes(sid), 'must not leak the live session id');
  const dash = (await h.admin.getDashboard()).body;
  assert.ok(dash.blockedAttempts.some((b) => b.student_id === '10107' && b.reason === 'MAIN_IN_PROGRESS'));
  // the original device still resumes via its own session id + device token; the session id alone is not enough
  assert.equal((await h.game.resume({ sessionId: sid })).body.state, 'IN_PROGRESS_ELSEWHERE');
  const resumed = await h.game.resume({ sessionId: sid, deviceToken: h.lastDeviceToken });
  assert.equal(resumed.body.state, 'GAME');
});

test('STORE_BUY outside the store -> 400 NOT_IN_STORE', async () => {
  const h = createHarness();
  const sid = await h.startMain({ tickets: 100 });
  const r = await h.game.handleAction(sid, 'STORE_BUY', { seq: 1, itemId: 'ice' });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'NOT_IN_STORE');
});

test('Joker does not reset the 1-item-per-draw flag; the next real card does', async () => {
  const h = createHarness();
  const sid = await h.startMain({ vault: 5000, inventory: ['ice', 'battery'] });
  assert.equal((await h.game.handleAction(sid, 'ITEM_USE', { seq: 1, slotIndex: 0 })).status, 200);
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 2 });
  h.setJokers([0]);
  const j = await h.game.handleAction(sid, 'PREDICT', { seq: 3, choice: 'HIGH' });
  assert.equal(j.body.outcome, 'JOKER');
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 4 });
  const blocked = await h.game.handleAction(sid, 'ITEM_USE', { seq: 5, slotIndex: 0 });
  assert.equal(blocked.body.code, 'ITEM_LIMIT_PER_DRAW');
  h.setJokers([0.99]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal((await h.game.handleAction(sid, 'ITEM_USE', { seq: 7, slotIndex: 0 })).status, 200);
});

test('Old phone with slots 1..5 all reserved -> 400 PHONE_NO_SLOT, item kept, clock not paused', async () => {
  const h = createHarness();
  const sid = await h.startMain({ inventory: ['old_phone'] });
  await h.patchState(sid, (st) => {
    for (let off = 1; off <= 5; off++) st.phoneCommitments[off] = { rank: 9, suit: '♠', band: 'HIGH_BAND' };
  });
  const r = await h.game.handleAction(sid, 'ITEM_USE', { seq: 1, slotIndex: 0 });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'PHONE_NO_SLOT');
  const st = JSON.parse((await h.db.prepare('SELECT state_json FROM sessions WHERE id = ?').bind(sid).first()).state_json);
  assert.deepEqual(st.inventory, ['old_phone']);
  assert.equal(st.itemUsedThisDraw, false);
  assert.equal(st.clock.cutscenePaused, false);
});

test('Admin: cancel/undo are status-conditional; entry code must be 2~20 ASCII letters/digits', async () => {
  const h = createHarness();
  const sid = await h.startMain({ vault: 850 });
  h.advance(31_000);
  await h.game.syncSession(sid);
  const p = (await h.admin.getDashboard()).body.pendingPayouts[0];
  assert.equal(p.confirm_code, confirmCodeOf(sid));
  assert.equal(p.confirm_code.length, 4);
  assert.equal((await h.admin.markPayoutPaid(p.id)).status, 200);
  const [u1, u2] = await Promise.all([h.admin.undoPayoutPaid(p.id), h.admin.undoPayoutPaid(p.id)]);
  assert.deepEqual([u1.status, u2.status].sort(), [200, 409]);
  const [c1, c2] = await Promise.all([h.admin.cancelPayout(p.id, '중복'), h.admin.cancelPayout(p.id, '중복2')]);
  assert.deepEqual([c1.status, c2.status].sort(), [200, 409]);
  const logs = await h.db.prepare("SELECT COUNT(*) c FROM admin_log WHERE action = 'PAYOUT_CANCEL'").first();
  assert.equal(logs.c, 1);

  for (const bad of ['A', 'ab cd', 'GROUND😀', '코드123', 'abc-123', 'A'.repeat(21), '   ']) {
    assert.equal((await h.admin.updateSettings({ entry_code: bad })).status, 400, `reject ${JSON.stringify(bad)}`);
  }
  assert.equal((await h.admin.updateSettings({ entry_code: ' Booth26 ' })).body.settings.entry_code, 'Booth26');
});

test('Session payload exposes serverNow and a MAIN-only confirm code', async () => {
  const h = createHarness();
  const sid = await h.startMain();
  const s = (await h.game.syncSession(sid)).body.session;
  assert.equal(typeof s.serverNow, 'number');
  assert.equal(s.confirmCode, confirmCodeOf(sid));
  const e = await h.enter(2);
  const ps = await h.game.startSession(e.body.entry.id, 'PRACTICE');
  assert.equal(ps.body.session.confirmCode, null);
});
