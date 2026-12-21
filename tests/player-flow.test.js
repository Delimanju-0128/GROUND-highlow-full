import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { createAdminService } from '../workers/admin/src/admin-service.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

function setupTestEnv(initialNow = 1_700_000_000_000, rngQueue = []) {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let nowMs = initialNow;
  let idx = 0;
  const rng = () => {
    if (idx < rngQueue.length) return rngQueue[idx++];
    return 0.5; // middle rank 8 (2 + floor(0.5*13) = 8)
  };
  const game = createGameService(db, { now: () => nowMs, rng });
  const admin = createAdminService(db, { ADMIN_PASSWORD: 'test-secret-password' }, { now: () => nowMs });
  return {
    db,
    game,
    admin,
    advance(ms) {
      nowMs += ms;
    },
    setRng(arr) {
      rngQueue.length = 0;
      rngQueue.push(...arr);
      idx = 0;
    },
  };
}

// Helper: rank r (2..14) corresponds to rng float ((r - 2) + 0.01) / 13
const rFloat = (rank) => (rank - 2 + 0.01) / 13;

test('Practice mode: 5-play cap, rules overlay on 1st only, items/store/joker disabled, no payout row', async () => {
  const ctx = setupTestEnv();
  const entryRes = await ctx.game.createEntry({ grade: 1, classNo: 5, studentNo: 6, name: '홍길동' });
  assert.equal(entryRes.status, 200);
  const entryId = entryRes.body.entry.id;
  assert.equal(entryRes.body.entry.displayName, '10506_홍길동');
  assert.equal(entryRes.body.entry.practiceRemaining, 5);

  for (let i = 1; i <= 5; i++) {
    const startRes = await ctx.game.startSession(entryId, 'PRACTICE');
    assert.equal(startRes.status, 200);
    assert.equal(startRes.body.showRulesOverlay, i === 1);
    assert.equal(startRes.body.session.practiceIndex, i);
    const sid = startRes.body.session.id;

    await ctx.game.beginSession(sid);

    // Practice mode must block STORE & items
    const storeRes = await ctx.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
    assert.equal(storeRes.status, 400);
    assert.equal(storeRes.body.code, 'PRACTICE_ITEMS_DISABLED');

    const buyRes = await ctx.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'ice' });
    assert.equal(buyRes.status, 400);
    assert.equal(buyRes.body.code, 'PRACTICE_ITEMS_DISABLED');

    const useRes = await ctx.game.handleAction(sid, 'ITEM_USE', { seq: 3, slotIndex: 0 });
    assert.equal(useRes.status, 400);
    assert.equal(useRes.body.code, 'PRACTICE_ITEMS_DISABLED');

    // Predicting awards 0 tickets in practice
    ctx.setRng([rFloat(10), 0.1]);
    const predRes = await ctx.game.handleAction(sid, 'PREDICT', { seq: 4, choice: 'HIGH' });
    assert.equal(predRes.status, 200);
    assert.equal(predRes.body.session.tickets, 0);

    // Expire timer to finish practice
    ctx.advance(31_000);
    const fin = await ctx.game.finishSession(sid);
    assert.equal(fin.body.session.status, 'FINISHED');
  }

  // 6th practice rejected
  const sixth = await ctx.game.startSession(entryId, 'PRACTICE');
  assert.equal(sixth.status, 400);
  assert.equal(sixth.body.code, 'PRACTICE_LIMIT_REACHED');

  // Verify NO payout rows created by practice sessions
  const payouts = await ctx.db.prepare('SELECT * FROM payouts').all();
  assert.equal(payouts.results.length, 0);
  ctx.db.close();
});

test('Entry expiry after 30 minutes keeps server practice count on re-entry', async () => {
  const ctx = setupTestEnv();
  const e1 = await ctx.game.createEntry({ grade: 2, classNo: 3, studentNo: 11, name: '이영희' });
  const p1 = await ctx.game.startSession(e1.body.entry.id, 'PRACTICE');
  await ctx.game.beginSession(p1.body.session.id);
  ctx.advance(31_000);
  await ctx.game.finishSession(p1.body.session.id);

  // Advance 31 minutes -> entry expires
  ctx.advance(31 * 60 * 1000);
  const startExpired = await ctx.game.startSession(e1.body.entry.id, 'PRACTICE');
  assert.equal(startExpired.status, 410);
  assert.equal(startExpired.body.code, 'ENTRY_EXPIRED');

  // Re-enter with same student -> practice count preserved (4 remaining!)
  const e2 = await ctx.game.createEntry({ grade: 2, classNo: 3, studentNo: 11, name: '이영희' });
  assert.equal(e2.status, 200);
  assert.equal(e2.body.entry.practiceUsed, 1);
  assert.equal(e2.body.entry.practiceRemaining, 4);
  ctx.db.close();
});

test('Main game: seq dedup, impossible prediction, CASH OUT, grace window, payout & duplicate block + admin allow', async () => {
  // Initial card rank 8, then draw 12 (WIN), then draw 14 (A, WIN)
  const ctx = setupTestEnv(1_700_000_000_000, [rFloat(8), 0.1]);
  const e1 = await ctx.game.createEntry({ grade: 1, classNo: 2, studentNo: 9, name: '박철수' });
  const startMain = await ctx.game.startSession(e1.body.entry.id, 'MAIN');
  assert.equal(startMain.status, 200);
  const sid = startMain.body.session.id;

  // Concurrent second main start on same entry fails cleanly
  const dupStart = await ctx.game.startSession(e1.body.entry.id, 'MAIN');
  assert.equal(dupStart.status, 409);

  await ctx.game.beginSession(sid);

  // CASH OUT rejected when pot == 100
  const emptyCash = await ctx.game.handleAction(sid, 'CASHOUT', { seq: 1 });
  assert.equal(emptyCash.status, 400);
  assert.equal(emptyCash.body.code, 'NOTHING_TO_CASHOUT');

  // Draw rank 14 (A) on HIGH -> WIN (+50, pot = 150)
  ctx.setRng([rFloat(14), 0.1]);
  const win1 = await ctx.game.handleAction(sid, 'PREDICT', { seq: 2, choice: 'HIGH' });
  assert.equal(win1.body.outcome, 'WIN');
  assert.equal(win1.body.session.pot, 150);
  assert.equal(win1.body.session.streak, 1);
  assert.equal(win1.body.session.tickets, 1);

  // Duplicate seq=2 is safely ignored (deduped)
  const dupSeq = await ctx.game.handleAction(sid, 'PREDICT', { seq: 2, choice: 'LOW' });
  assert.equal(dupSeq.status, 200);
  assert.equal(dupSeq.body.deduped, true);
  assert.equal(dupSeq.body.session.drawCount, 1);

  // Impossible prediction: HIGH on A (rank 14) rejected
  const imp = await ctx.game.handleAction(sid, 'PREDICT', { seq: 3, choice: 'HIGH' });
  assert.equal(imp.status, 400);
  assert.equal(imp.body.code, 'IMPOSSIBLE_PREDICTION');

  // Test +0.5s grace window: advance 30,300ms (remaining = -300ms, within 500ms grace)
  ctx.advance(30_300);
  const cashOk = await ctx.game.handleAction(sid, 'CASHOUT', { seq: 4 });
  assert.equal(cashOk.status, 200);
  assert.equal(cashOk.body.banked, 50);
  assert.equal(cashOk.body.session.vault, 50);
  assert.equal(cashOk.body.session.pot, 100);
  assert.equal(cashOk.body.session.currentCard.rank, 14); // card stays on cashout

  // Advance another 300ms (remaining = -600ms, beyond 500ms grace) -> auto timeout!
  ctx.advance(300);
  const afterGrace = await ctx.game.handleAction(sid, 'PREDICT', { seq: 5, choice: 'LOW' });
  assert.equal(afterGrace.body.timedOut, true);
  assert.equal(afterGrace.body.session.status, 'FINISHED');
  assert.equal(afterGrace.body.session.finalScore, 50);
  assert.equal(afterGrace.body.session.gradeLevel, 2); // 1~199 = grade 2

  // Reload restores MAIN_RESULT
  const resumed = await ctx.game.resume({ sessionId: sid });
  assert.equal(resumed.body.state, 'MAIN_RESULT');
  assert.equal(resumed.body.session.finalScore, 50);

  // Unique payout created
  const payouts = await ctx.db.prepare('SELECT * FROM payouts WHERE session_id = ?').bind(sid).all();
  assert.equal(payouts.results.length, 1);
  assert.equal(payouts.results[0].status, 'PENDING');

  // Re-entry by same student blocked & logged to blocked_attempts
  const blockedRes = await ctx.game.createEntry({ grade: 1, classNo: 2, studentNo: 9, name: '박철수' });
  assert.equal(blockedRes.status, 403);
  assert.equal(blockedRes.body.code, 'ALREADY_PLAYED');
  assert.equal(blockedRes.body.message, '이미 플레이했어요. 담당자에게 문의하세요');

  const blockedRows = await ctx.db.prepare('SELECT * FROM blocked_attempts WHERE resolved = 0').all();
  assert.equal(blockedRows.results.length, 1);

  // Admin clicks "1회 더 허용" -> re-confirming immediately succeeds!
  await ctx.admin.allowExtraPlay('10209');
  const retryEntry = await ctx.game.createEntry({ grade: 1, classNo: 2, studentNo: 9, name: '박철수' });
  assert.equal(retryEntry.status, 200);
  assert.equal(retryEntry.body.state, 'WAITING');
  ctx.db.close();
});
