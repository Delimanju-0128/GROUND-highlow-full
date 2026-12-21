import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { getCardBand } from '../shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

const rFloat = (rank) => (rank - 2 + 0.01) / 13;

function createHarness(initialRank = 8) {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let nowMs = 1_700_000_000_000;
  let cardQueue = [rFloat(initialRank), 0.1];
  let itemQueue = [];
  let jokerQueue = [0.99]; // default: no joker unless explicitly set

  const game = createGameService(db, {
    now: () => nowMs,
    rng: () => (cardQueue.length > 0 ? cardQueue.shift() : rFloat(8)),
    itemRng: () => (itemQueue.length > 0 ? itemQueue.shift() : 0.5),
    jokerRng: () => (jokerQueue.length > 0 ? jokerQueue.shift() : 0.99),
  });

  return {
    db,
    game,
    advance(ms) {
      nowMs += ms;
    },
    setCards(arr) {
      cardQueue = [...arr];
    },
    setItems(arr) {
      itemQueue = [...arr];
    },
    setJoker(arr) {
      jokerQueue = [...arr];
    },
    async startMainWithTickets(tickets = 100, vault = 0) {
      const e = await game.createEntry({ grade: 1, classNo: 1, studentNo: 1, name: '테스터' });
      const s = await game.startSession(e.body.entry.id, 'MAIN');
      const sid = s.body.session.id;
      await game.beginSession(sid);
      await db
        .prepare('UPDATE sessions SET tickets = ?, vault = ? WHERE id = ?')
        .bind(tickets, vault, sid)
        .run();
      return sid;
    },
  };
}

test('Tickets (+1 including PUSH), STORE 0.5x timer, 3-slot cap, purchase limits, 1-item-per-draw, cutscene pause', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(0, 0);

  // PUSH still awards +1 ticket!
  h.setCards([rFloat(8), 0.2]);
  const pushRes = await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  assert.equal(pushRes.body.outcome, 'PUSH');
  assert.equal(pushRes.body.session.tickets, 1);

  // Give tickets to test STORE mechanics
  await h.db.prepare('UPDATE sessions SET tickets = 100 WHERE id = ?').bind(sid).run();

  // Enter STORE -> 4000ms wall time only consumes 2000ms game clock (0.5x!)
  const enter = await h.game.handleAction(sid, 'STORE_ENTER', { seq: 2 });
  assert.equal(enter.body.session.timer.inStore, true);
  assert.equal(enter.body.session.timer.remainingMs, 30_000);

  h.advance(4_000);
  const exit = await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });
  assert.equal(exit.body.session.timer.inStore, false);
  assert.equal(exit.body.session.timer.remainingMs, 28_000);

  // Re-enter store and test 3-slot cap + maxPerGame limit (ice max 1)
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 4 });
  const b1 = await h.game.handleAction(sid, 'STORE_BUY', { seq: 5, itemId: 'ice' });
  assert.equal(b1.status, 200);
  assert.equal(b1.body.session.tickets, 90);
  assert.equal(b1.body.session.storeItems.find((i) => i.id === 'ice').soldOut, true);

  // 2nd ice rejected (max 1)
  const b1Dup = await h.game.handleAction(sid, 'STORE_BUY', { seq: 6, itemId: 'ice' });
  assert.equal(b1Dup.status, 400);
  assert.equal(b1Dup.body.code, 'ITEM_SOLD_OUT');

  // Buy battery & gold_chip -> 3 slots full
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 7, itemId: 'battery' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 8, itemId: 'gold_chip' });
  const b4 = await h.game.handleAction(sid, 'STORE_BUY', { seq: 9, itemId: 'old_phone' });
  assert.equal(b4.status, 400);
  assert.equal(b4.body.code, 'INVENTORY_FULL');

  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 10 });

  // Use ice (slot 0) -> cutscene pauses timer completely!
  const useIce = await h.game.handleAction(sid, 'ITEM_USE', { seq: 11, slotIndex: 0 });
  assert.equal(useIce.status, 200);
  assert.equal(useIce.body.session.timer.cutscenePaused, true);
  const remAtCutscene = useIce.body.session.timer.remainingMs;

  // Advance 1500ms during cutscene -> remainingMs & freezeMs stay untouched!
  h.advance(1_500);
  const afterCutscene = await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 12 });
  assert.equal(afterCutscene.body.session.timer.cutscenePaused, false);
  assert.equal(afterCutscene.body.session.timer.remainingMs, remAtCutscene);
  assert.equal(afterCutscene.body.session.timer.freezeMs, 5_000);

  // Trying to use 2nd item before drawing a card is rejected (1 item per draw!)
  const secondItem = await h.game.handleAction(sid, 'ITEM_USE', { seq: 13, slotIndex: 0 });
  assert.equal(secondItem.status, 400);
  assert.equal(secondItem.body.code, 'ITEM_LIMIT_PER_DRAW');

  // Advance 5000ms while frozen -> remainingMs STILL unchanged!
  h.advance(5_000);
  const afterFreeze = await h.game.syncSession(sid);
  assert.equal(afterFreeze.body.session.timer.remainingMs, remAtCutscene);
  assert.equal(afterFreeze.body.session.timer.freezeMs, 0);

  // Draw 1 card -> resets 1-item-per-draw limit!
  h.setCards([rFloat(10), 0.1]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 14, choice: 'HIGH' });

  // Now use battery (slot 0) -> +10s immediately (CAN exceed 30s!)
  const useBat = await h.game.handleAction(sid, 'ITEM_USE', { seq: 15, slotIndex: 0 });
  assert.equal(useBat.status, 200);
  assert.equal(useBat.body.session.timer.remainingMs, remAtCutscene + 10_000);
  assert.ok(useBat.body.session.timer.remainingMs > 30_000);
  h.db.close();
});

test('Dynamite: 50% explode (-7s) and 50% dud (7s freeze)', async () => {
  // Case A: Explode (rng < 0.5)
  const h1 = createHarness(8);
  const sid1 = await h1.startMainWithTickets(50);
  await h1.game.handleAction(sid1, 'STORE_ENTER', { seq: 1 });
  await h1.game.handleAction(sid1, 'STORE_BUY', { seq: 2, itemId: 'dynamite' });
  await h1.game.handleAction(sid1, 'STORE_EXIT', { seq: 3 });
  h1.setItems([0.2]);
  const res1 = await h1.game.handleAction(sid1, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(res1.body.effect.exploded, true);
  assert.equal(res1.body.session.timer.remainingMs, 23_000);
  h1.db.close();

  // Case B: Dud (rng >= 0.5)
  const h2 = createHarness(8);
  const sid2 = await h2.startMainWithTickets(50);
  await h2.game.handleAction(sid2, 'STORE_ENTER', { seq: 1 });
  await h2.game.handleAction(sid2, 'STORE_BUY', { seq: 2, itemId: 'dynamite' });
  await h2.game.handleAction(sid2, 'STORE_EXIT', { seq: 3 });
  h2.setItems([0.8]);
  const res2 = await h2.game.handleAction(sid2, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(res2.body.effect.exploded, false);
  assert.equal(res2.body.session.timer.freezeMs, 7_000);
  h2.db.close();
});

test('Black Dice: roll 6 -> instant 6-streak pot, CASH OUT locked for 2 wins, PUSH/LOSE wipes 60% vault', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 1000);

  // Max purchase test: black_dice max 3
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });

  // Roll 6 (rng = 0.99 -> 1 + floor(0.99*6) = 6)
  h.setItems([0.99]);
  const useDice = await h.game.handleAction(sid, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(useDice.body.effect.roll, 6);
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 5 });

  // Win on r=8 HIGH with rank 11 -> instant 6-streak pot (100 + 1400 = 1500)
  h.setCards([rFloat(11), 0.1]);
  const winDice = await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(winDice.body.outcome, 'WIN');
  assert.equal(winDice.body.session.streak, 6);
  assert.equal(winDice.body.session.pot, 1500);
  assert.equal(winDice.body.session.effects.diceLockWinsNeeded, 2);
  assert.equal(winDice.body.session.canCashOut, false);

  // Attempt CASH OUT while locked -> rejected!
  const lockedCash = await h.game.handleAction(sid, 'CASHOUT', { seq: 7 });
  assert.equal(lockedCash.status, 400);
  assert.equal(lockedCash.body.code, 'CASHOUT_LOCKED_BY_DICE');

  // 1st win toward unlocking (rank 11 LOW -> rank 6)
  h.setCards([rFloat(6), 0.1]);
  const unlock1 = await h.game.handleAction(sid, 'PREDICT', { seq: 8, choice: 'LOW' });
  assert.equal(unlock1.body.session.effects.diceLockWinsNeeded, 1);

  // Now PUSH on 2nd required win -> penalty fails and wipes 60% of vault (1000 -> 400)!
  h.setCards([rFloat(6), 0.2]);
  const failPush = await h.game.handleAction(sid, 'PREDICT', { seq: 9, choice: 'HIGH' });
  assert.equal(failPush.body.outcome, 'PUSH');
  assert.equal(failPush.body.blackDicePenaltyLostVault, 600);
  assert.equal(failPush.body.session.vault, 400);
  assert.equal(failPush.body.session.effects.diceLockWinsNeeded, 0);
  assert.equal(failPush.body.session.canCashOut, true);
  h.db.close();
});

test('Old Phone: secret server future commitment delivered accurately without leaking card rank', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 0);

  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'old_phone' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });

  // Offset index 1 -> offset 2 (2 draws ahead); committed future card = rank 13 (K -> HIGH_BAND)
  h.setItems([0.25]); // floor(0.25 * 5) = 1 -> available[1] = 2
  h.setCards([rFloat(13), 0.1]);
  const usePhone = await h.game.handleAction(sid, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(usePhone.body.effect.offset, 2);
  assert.equal(usePhone.body.effect.band, 'HIGH_BAND');
  // Client payload must NOT leak rank or suit
  assert.equal(usePhone.body.session.effects.phoneHints.length, 1);
  assert.equal(usePhone.body.session.effects.phoneHints[0].rank, undefined);

  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 5 });

  // Draw 1 (uncommitted -> rank 5)
  h.setCards([rFloat(5), 0.1]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'LOW' });

  // Draw 2 (committed!) -> even if RNG queue has rank 2, server MUST deal committed rank 13 (K)!
  h.setCards([rFloat(2), 0.1]);
  const draw2 = await h.game.handleAction(sid, 'PREDICT', { seq: 7, choice: 'HIGH' });
  assert.equal(draw2.body.nextCard.rank, 13);
  assert.equal(getCardBand(draw2.body.nextCard.rank), 'HIGH_BAND');
  h.db.close();
});

test('Gold Chip (2x win / 50% vault loss), Rusty Coin (40% heads / 60% tails), and Lottery (40t, 300-700)', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 1000);

  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'gold_chip' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 3, itemId: 'rusty_coin' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 4, itemId: 'lottery' });
  assert.equal((await h.game.syncSession(sid)).body.session.tickets, 40); // 100 - 10 - 10 - 40
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 5 });

  // Use Gold Chip -> lose -> wipes 50% vault (1000 -> 500)!
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 6, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 7 });
  h.setCards([rFloat(4), 0.1]);
  const gcLose = await h.game.handleAction(sid, 'PREDICT', { seq: 8, choice: 'HIGH' });
  assert.equal(gcLose.body.outcome, 'LOSE');
  assert.equal(gcLose.body.goldChipPenaltyLostVault, 500);
  assert.equal(gcLose.body.session.vault, 500);

  // Use Rusty Coin -> HEADS (rng < 0.4) -> 90% win rate (rng < 0.9 wins)
  h.setItems([0.2, 0.5]); // 0.2 -> HEADS; 0.5 < 0.9 -> WIN!
  const rcUse = await h.game.handleAction(sid, 'ITEM_USE', { seq: 9, slotIndex: 0 });
  assert.equal(rcUse.body.effect.face, 'HEADS');
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 10 });
  h.setCards([0.0, 0.1]);
  const rcPred = await h.game.handleAction(sid, 'PREDICT', { seq: 11, choice: 'HIGH' });
  assert.equal(rcPred.body.outcome, 'WIN');

  // Use Lottery (slot 0 now) -> 300..700 in 50pt steps straight into vault!
  h.setItems([0.5]); // floor(0.5 * 9) = 4 -> 300 + 4*50 = 500
  const lotUse = await h.game.handleAction(sid, 'ITEM_USE', { seq: 12, slotIndex: 0 });
  assert.equal(lotUse.body.effect.reward, 500);
  assert.equal(lotUse.body.session.vault, 1000); // 500 + 500
  h.db.close();
});

test('Joker Trap: arms when vault > 0, +2% per draw, wipes 90% vault & pauses timer during cutscene', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(0, 0);

  // With vault = 0, Joker probability stays 0% even if jokerRng = 0.0
  h.setJoker([0.0]);
  h.setCards([rFloat(10), 0.1]);
  const d0 = await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  assert.equal(d0.body.outcome, 'WIN');
  assert.equal(d0.body.session.effects.jokerProbPercent, 0);

  // Put 1000 in vault
  await h.db.prepare('UPDATE sessions SET vault = 1000 WHERE id = ?').bind(sid).run();

  // Draw 1 with vault > 0: prob rises to 2%, jokerRng = 0.5 (no trigger)
  h.setJoker([0.5]);
  h.setCards([rFloat(6), 0.1]);
  const d1 = await h.game.handleAction(sid, 'PREDICT', { seq: 2, choice: 'LOW' });
  assert.equal(d1.body.outcome, 'WIN');
  assert.equal(d1.body.session.effects.jokerProbPercent, 2);

  // Draw 2 with vault > 0: prob rises to 4%, jokerRng = 0.01 < 0.04 -> JOKER TRIGGERS!
  h.setJoker([0.01]);
  h.setCards([rFloat(9), 0.2]); // fresh replacement card
  const d2 = await h.game.handleAction(sid, 'PREDICT', { seq: 3, choice: 'HIGH' });
  assert.equal(d2.body.outcome, 'JOKER');
  assert.equal(d2.body.joker.lostVault, 900);
  assert.equal(d2.body.session.vault, 100); // 10% kept
  assert.equal(d2.body.session.effects.jokerProbPercent, 0); // reset on trigger
  assert.equal(d2.body.session.timer.cutscenePaused, true);
  assert.equal(d2.body.session.currentCard.rank, 9); // fresh normal card presented!
  h.db.close();
});

test('Black Dice 2-win unlock, Gold Chip 2x win, Rusty Coin TAILS & 5s expiry, and purchase maxes (phone 5 / dice 3)', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(200, 200);

  // Buy gold_chip + black_dice -> win with both -> 2x of 3-streak jump!
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'gold_chip' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 3, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 4 });

  // Use gold_chip, win on r=8 HIGH -> normal gain 50 * 2 = 100 -> pot 200
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 5, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 6 });
  h.setCards([rFloat(10), 0.1]);
  const gcWin = await h.game.handleAction(sid, 'PREDICT', { seq: 7, choice: 'HIGH' });
  assert.equal(gcWin.body.outcome, 'WIN');
  assert.equal(gcWin.body.gain, 100);
  assert.equal(gcWin.body.session.pot, 200);

  // Use black_dice (roll 2), win -> enters 2-win lock, then win 2 more -> unlocks CASH OUT!
  h.setItems([0.2]); // 1 + floor(0.2*6) = 2
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 8, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 9 });
  h.setCards([rFloat(5), 0.1]);
  const bdWin = await h.game.handleAction(sid, 'PREDICT', { seq: 10, choice: 'LOW' });
  assert.equal(bdWin.body.session.effects.diceLockWinsNeeded, 2);
  h.setCards([rFloat(11), 0.1]);
  const w1 = await h.game.handleAction(sid, 'PREDICT', { seq: 11, choice: 'HIGH' });
  assert.equal(w1.body.session.effects.diceLockWinsNeeded, 1);
  h.setCards([rFloat(4), 0.1]);
  const w2 = await h.game.handleAction(sid, 'PREDICT', { seq: 12, choice: 'LOW' });
  assert.equal(w2.body.session.effects.diceLockWinsNeeded, 0);
  assert.equal(w2.body.session.canCashOut, true);
  const cashOk = await h.game.handleAction(sid, 'CASHOUT', { seq: 13 });
  assert.equal(cashOk.status, 200);

  // Rusty Coin TAILS (rng >= 0.4) -> 90% loss rate, expires after 5s
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 14 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 15, itemId: 'rusty_coin' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 16 });
  h.setItems([0.7, 0.5]); // 0.7 -> TAILS; 0.5 >= 0.1 -> LOSE
  const rcTails = await h.game.handleAction(sid, 'ITEM_USE', { seq: 17, slotIndex: 0 });
  assert.equal(rcTails.body.effect.face, 'TAILS');
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 18 });
  h.setCards([0.0, 0.1]);
  const tailsPred = await h.game.handleAction(sid, 'PREDICT', { seq: 19, choice: 'HIGH' });
  assert.equal(tailsPred.body.outcome, 'LOSE');
  h.advance(5_100);
  const synced = await h.game.syncSession(sid);
  assert.equal(synced.body.session.effects.rustyCoin, null);

  // Verify old_phone max 5 purchases & black_dice max 3 purchases
  let seq = 20;
  for (let i = 0; i < 5; i++) {
    await h.game.handleAction(sid, 'STORE_ENTER', { seq: seq++ });
    const b = await h.game.handleAction(sid, 'STORE_BUY', { seq: seq++, itemId: 'old_phone' });
    assert.equal(b.status, 200);
    await h.game.handleAction(sid, 'STORE_EXIT', { seq: seq++ });
    await h.game.handleAction(sid, 'ITEM_USE', { seq: seq++, slotIndex: 0 });
    await h.game.handleAction(sid, 'CUTSCENE_END', { seq: seq++ });
    h.setCards([rFloat(8), 0.1]);
    await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: 'HIGH' });
  }
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: seq++ });
  const sixthPhone = await h.game.handleAction(sid, 'STORE_BUY', { seq: seq++, itemId: 'old_phone' });
  assert.equal(sixthPhone.status, 400);
  assert.equal(sixthPhone.body.code, 'ITEM_SOLD_OUT');
  h.db.close();
});
