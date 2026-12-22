import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { withDeviceTokens } from './helpers/device-client.js';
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

  const game = withDeviceTokens(createGameService(db, {
    now: () => nowMs,
    rng: () => (cardQueue.length > 0 ? cardQueue.shift() : rFloat(8)),
    itemRng: () => (itemQueue.length > 0 ? itemQueue.shift() : 0.5),
    jokerRng: () => (jokerQueue.length > 0 ? jokerQueue.shift() : 0.99),
  }));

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
      const e = await game.createEntry({
        grade: 1,
        classNo: 1,
        studentNo: 1,
        name: '테스터',
        entryCode: 'GROUND',
      });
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

test('Tickets (+1 including PUSH), STORE 0.5x vs Freeze priority, STORE 0s auto-close, 3-slot cap, purchase limits, 1-item-per-draw, cutscene pause', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(0, 0);

  // PUSH still awards +1 ticket
  h.setCards([rFloat(8), 0.2]);
  const pushRes = await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  assert.equal(pushRes.body.outcome, 'PUSH');
  assert.equal(pushRes.body.session.tickets, 1);

  await h.db.prepare('UPDATE sessions SET tickets = 100 WHERE id = ?').bind(sid).run();

  // Enter STORE -> 4000ms wall time consumes 2000ms game clock (0.5x)
  const enter = await h.game.handleAction(sid, 'STORE_ENTER', { seq: 2 });
  assert.equal(enter.body.session.timer.inStore, true);
  assert.equal(enter.body.session.timer.remainingMs, 30_000);

  h.advance(4_000);
  const exit = await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });
  assert.equal(exit.body.session.timer.inStore, false);
  assert.equal(exit.body.session.timer.remainingMs, 28_000);

  // Buy ice, battery, dynamite (3 slots full)
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 4 });
  const b1 = await h.game.handleAction(sid, 'STORE_BUY', { seq: 5, itemId: 'ice' });
  assert.equal(b1.status, 200);
  assert.equal(b1.body.session.tickets, 90);
  assert.equal(b1.body.session.storeItems.find((i) => i.id === 'ice').soldOut, true);

  const b1Dup = await h.game.handleAction(sid, 'STORE_BUY', { seq: 6, itemId: 'ice' });
  assert.equal(b1Dup.status, 400);
  assert.equal(b1Dup.body.code, 'ITEM_SOLD_OUT');

  await h.game.handleAction(sid, 'STORE_BUY', { seq: 7, itemId: 'battery' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 8, itemId: 'dynamite' });
  const b4 = await h.game.handleAction(sid, 'STORE_BUY', { seq: 9, itemId: 'old_phone' });
  assert.equal(b4.status, 400);
  assert.equal(b4.body.code, 'INVENTORY_FULL');

  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 10 });

  // Use ice -> cutscene pauses timer completely
  const useIce = await h.game.handleAction(sid, 'ITEM_USE', { seq: 11, slotIndex: 0 });
  assert.equal(useIce.body.session.timer.cutscenePaused, true);
  const remAtCutscene = useIce.body.session.timer.remainingMs; // 28,000

  h.advance(1_500);
  const afterCutscene = await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 12 });
  assert.equal(afterCutscene.body.session.timer.remainingMs, remAtCutscene);
  assert.equal(afterCutscene.body.session.timer.freezeMs, 5_000);

  // 2nd item before drawing card rejected
  const secondItem = await h.game.handleAction(sid, 'ITEM_USE', { seq: 13, slotIndex: 0 });
  assert.equal(secondItem.status, 400);
  assert.equal(secondItem.body.code, 'ITEM_LIMIT_PER_DRAW');

  // Enter STORE WHILE FROZEN (5s freeze active): timer MUST stay completely frozen (0x, NOT 0.5x!)
  const enterWhileFrozen = await h.game.handleAction(sid, 'STORE_ENTER', { seq: 14 });
  assert.equal(enterWhileFrozen.body.session.timer.rate, 0);
  h.advance(3_000); // 3s inside STORE consumes 3s of freeze, 0s of remainingMs!
  const syncFrozenStore = await h.game.syncSession(sid);
  assert.equal(syncFrozenStore.body.session.timer.remainingMs, remAtCutscene);
  assert.equal(syncFrozenStore.body.session.timer.freezeMs, 2_000);
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 15 });

  // Draw 1 card -> resets 1-item-per-draw; now use Dynamite DUD (7s freeze) -> cumulative freeze 2,000 + 7,000 = 9,000ms!
  h.setCards([rFloat(10), 0.1]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 16, choice: 'HIGH' });
  h.setItems([0.8]); // DUD
  const useDud = await h.game.handleAction(sid, 'ITEM_USE', { seq: 17, slotIndex: 1 });
  assert.equal(useDud.body.effect.exploded, false);
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 18 });
  const afterCumulative = await h.game.syncSession(sid);
  assert.equal(afterCumulative.body.session.timer.freezeMs, 9_000);

  // Consume all 9s freeze
  h.advance(9_000);
  await h.game.syncSession(sid);

  // Draw card & use Battery (+10s -> 38,000ms, exceeds 30s!)
  h.setCards([rFloat(11), 0.1]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 19, choice: 'HIGH' });
  const useBat = await h.game.handleAction(sid, 'ITEM_USE', { seq: 20, slotIndex: 0 });
  assert.equal(useBat.body.session.timer.remainingMs, 38_000);
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 21 });

  // Enter STORE and stay until 0s -> auto closes store & finishes session immediately!
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 22 });
  h.advance(76_000); // 76s * 0.5x = 38s -> 0s!
  const timeoutInStore = await h.game.syncSession(sid);
  assert.equal(timeoutInStore.body.timedOut, true);
  assert.equal(timeoutInStore.body.session.status, 'FINISHED');
  assert.equal(timeoutInStore.body.session.timer.inStore, false);
  h.db.close();
});

test('Dynamite explosion to 0s: clamps at 0s and immediately finishes game on cutscene end (no +0.5s grace exploit)', async () => {
  // Case 1: Normal finish right on CUTSCENE_END
  const h1 = createHarness(8);
  const sid1 = await h1.startMainWithTickets(50, 300);
  await h1.game.handleAction(sid1, 'STORE_ENTER', { seq: 1 });
  await h1.game.handleAction(sid1, 'STORE_BUY', { seq: 2, itemId: 'dynamite' });
  await h1.game.handleAction(sid1, 'STORE_EXIT', { seq: 3 });

  // Advance 25s so 5s remain, win once so pot = 150
  h1.advance(25_000);
  h1.setCards([rFloat(11), 0.1]);
  await h1.game.handleAction(sid1, 'PREDICT', { seq: 4, choice: 'HIGH' });

  // Dynamite explodes (-7s from 5s -> 0s!)
  h1.setItems([0.1]); // explode
  const useDyn = await h1.game.handleAction(sid1, 'ITEM_USE', { seq: 5, slotIndex: 0 });
  assert.equal(useDyn.body.effect.exploded, true);
  assert.equal(useDyn.body.session.timer.remainingMs, 0);

  // Immediately upon CUTSCENE_END -> game finishes, unbanked pot (150) disappears, finalScore = 300
  const endCut = await h1.game.handleAction(sid1, 'CUTSCENE_END', { seq: 6 });
  assert.equal(endCut.body.timedOut, true);
  assert.equal(endCut.body.session.status, 'FINISHED');
  assert.equal(endCut.body.session.finalScore, 300);
  h1.db.close();

  // Case 2: Sneaky client skips CUTSCENE_END and sends CASHOUT right after 0s explosion -> rejected & finalized!
  const h2 = createHarness(8);
  const sid2 = await h2.startMainWithTickets(50, 300);
  await h2.game.handleAction(sid2, 'STORE_ENTER', { seq: 1 });
  await h2.game.handleAction(sid2, 'STORE_BUY', { seq: 2, itemId: 'dynamite' });
  await h2.game.handleAction(sid2, 'STORE_EXIT', { seq: 3 });
  h2.advance(25_000);
  h2.setCards([rFloat(11), 0.1]);
  await h2.game.handleAction(sid2, 'PREDICT', { seq: 4, choice: 'HIGH' });
  h2.setItems([0.1]);
  await h2.game.handleAction(sid2, 'ITEM_USE', { seq: 5, slotIndex: 0 });

  const sneakyCash = await h2.game.handleAction(sid2, 'CASHOUT', { seq: 6 });
  assert.equal(sneakyCash.body.timedOut, true);
  assert.equal(sneakyCash.body.session.status, 'FINISHED');
  assert.equal(sneakyCash.body.session.finalScore, 300); // 150 pot NOT banked!
  h2.db.close();
});

test('Black Dice: 1st prediction LOSE/PUSH expires without penalty; jump + 2-win lock; PUSH in lock resets pot=100/streak=0 + 60% vault loss; timeout during lock has NO vault loss', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 1000);

  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 3, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 4, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 5 });

  // Dice #1: First prediction PUSH -> expires WITHOUT 60% vault penalty!
  h.setItems([0.99]); // roll 6
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 6, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 7 });
  h.setCards([rFloat(8), 0.2]); // PUSH on 8
  const pushFirst = await h.game.handleAction(sid, 'PREDICT', { seq: 8, choice: 'HIGH' });
  assert.equal(pushFirst.body.outcome, 'PUSH');
  assert.equal(pushFirst.body.blackDiceExpiredNoPenalty, true);
  assert.equal(pushFirst.body.session.effects.blackDicePending, 0);
  assert.equal(pushFirst.body.session.effects.diceLockWinsNeeded, 0);
  assert.equal(pushFirst.body.session.vault, 1000); // untouched!

  // Dice #2: First prediction LOSE -> expires WITHOUT 60% vault penalty!
  h.setItems([0.8]); // roll 5
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 9, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 10 });
  h.setCards([rFloat(4), 0.2]); // LOSE on HIGH
  const loseFirst = await h.game.handleAction(sid, 'PREDICT', { seq: 11, choice: 'HIGH' });
  assert.equal(loseFirst.body.outcome, 'LOSE');
  assert.equal(loseFirst.body.blackDiceExpiredNoPenalty, true);
  // No 60% dice penalty, but it is an ordinary failure -> Section 4.2 5% cut (1000 -> 950)
  assert.equal(loseFirst.body.blackDicePenaltyLostVault, 0);
  assert.equal(loseFirst.body.failPenaltyLostVault, 50);
  assert.equal(loseFirst.body.session.vault, 950);

  // Dice #3: First prediction WIN (roll 6 from rank 4 HIGH -> rank 8) -> jumps to 6-streak, locks CASH OUT for 2 wins
  h.setItems([0.99]); // roll 6
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 12, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 13 });
  h.setCards([rFloat(8), 0.1]);
  const winDice = await h.game.handleAction(sid, 'PREDICT', { seq: 14, choice: 'HIGH' });
  assert.equal(winDice.body.outcome, 'WIN');
  assert.equal(winDice.body.session.streak, 6);
  assert.ok(winDice.body.session.pot > 100);
  assert.equal(winDice.body.session.effects.diceLockWinsNeeded, 2);
  assert.equal(winDice.body.session.canCashOut, false);

  // PUSH during 2-win lock -> resets pot=100 & streak=0 AND removes 60% vault (950 -> 380), no extra 5%!
  h.setCards([rFloat(8), 0.3]);
  const failLockPush = await h.game.handleAction(sid, 'PREDICT', { seq: 15, choice: 'HIGH' });
  assert.equal(failLockPush.body.outcome, 'PUSH');
  assert.equal(failLockPush.body.blackDicePenaltyLostVault, 570);
  assert.equal(failLockPush.body.failPenaltyLostVault, 0);
  assert.equal(failLockPush.body.session.vault, 380);
  assert.equal(failLockPush.body.session.pot, 100); // pot reset!
  assert.equal(failLockPush.body.session.streak, 0); // streak reset!
  assert.equal(failLockPush.body.session.canCashOut, false);
  h.db.close();

  // Separate check: Timeout (0s) while diceLockWinsNeeded > 0 does NOT deduct 60% from vault!
  const hTimeout = createHarness(8);
  const sidT = await hTimeout.startMainWithTickets(50, 1000);
  await hTimeout.game.handleAction(sidT, 'STORE_ENTER', { seq: 1 });
  await hTimeout.game.handleAction(sidT, 'STORE_BUY', { seq: 2, itemId: 'black_dice' });
  await hTimeout.game.handleAction(sidT, 'STORE_EXIT', { seq: 3 });
  hTimeout.setItems([0.5]);
  await hTimeout.game.handleAction(sidT, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  await hTimeout.game.handleAction(sidT, 'CUTSCENE_END', { seq: 5 });
  hTimeout.setCards([rFloat(11), 0.1]);
  const w = await hTimeout.game.handleAction(sidT, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(w.body.session.effects.diceLockWinsNeeded, 2);

  hTimeout.advance(31_000);
  const fin = await hTimeout.game.finishSession(sidT);
  assert.equal(fin.body.session.status, 'FINISHED');
  assert.equal(fin.body.session.finalScore, 1000); // NO 60% deduction on timeout!
  hTimeout.db.close();
});

test('Gold Chip + Black Dice interactions: Gold Chip PUSH carryover & sequential 60% -> 50% deduction on simultaneous LOSE', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 1000);

  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 3, itemId: 'gold_chip' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 4, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 5 });

  // 1) Activate Black Dice -> win -> diceLockWinsNeeded = 2
  h.setItems([0.5]);
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 6, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 7 });
  h.setCards([rFloat(10), 0.1]);
  await h.game.handleAction(sid, 'PREDICT', { seq: 8, choice: 'HIGH' });

  // 2) Activate Gold Chip during dice lock -> PUSH!
  //    Black Dice lock fails (-60%: 1000 -> 400), BUT Gold Chip carries over without -50%!
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 9, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 10 });
  h.setCards([rFloat(10), 0.2]); // PUSH on 10
  const pushCombo = await h.game.handleAction(sid, 'PREDICT', { seq: 11, choice: 'HIGH' });
  assert.equal(pushCombo.body.outcome, 'PUSH');
  assert.equal(pushCombo.body.blackDicePenaltyLostVault, 600);
  assert.equal(pushCombo.body.goldChipPenaltyLostVault, 0);
  assert.equal(pushCombo.body.goldChipCarriedOver, true);
  assert.equal(pushCombo.body.session.vault, 400);
  assert.equal(pushCombo.body.session.effects.goldChipActive, true);

  // 3) Next draw: Activate 2nd Black Dice -> win (with carried-over Gold Chip 2x!) -> diceLockWinsNeeded = 2
  h.setItems([0.2]);
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 12, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 13 });
  h.setCards([rFloat(12), 0.1]);
  const winCarried = await h.game.handleAction(sid, 'PREDICT', { seq: 14, choice: 'HIGH' });
  assert.equal(winCarried.body.outcome, 'WIN');
  assert.equal(winCarried.body.session.effects.goldChipActive, false);
  assert.equal(winCarried.body.session.effects.diceLockWinsNeeded, 2);

  // Now test simultaneous LOSE of Black Dice lock (60%) + Gold Chip (50%) on a fresh session with vault = 105:
  // afterDice = Math.floor(105 * 0.4) = 42; afterChip = Math.floor(42 * 0.5) = 21
  const h2 = createHarness(8);
  const sid2 = await h2.startMainWithTickets(100, 105);
  await h2.game.handleAction(sid2, 'STORE_ENTER', { seq: 1 });
  await h2.game.handleAction(sid2, 'STORE_BUY', { seq: 2, itemId: 'black_dice' });
  await h2.game.handleAction(sid2, 'STORE_BUY', { seq: 3, itemId: 'gold_chip' });
  await h2.game.handleAction(sid2, 'STORE_EXIT', { seq: 4 });

  h2.setItems([0.3]);
  await h2.game.handleAction(sid2, 'ITEM_USE', { seq: 5, slotIndex: 0 });
  await h2.game.handleAction(sid2, 'CUTSCENE_END', { seq: 6 });
  h2.setCards([rFloat(10), 0.1]);
  await h2.game.handleAction(sid2, 'PREDICT', { seq: 7, choice: 'HIGH' }); // lock = 2

  await h2.game.handleAction(sid2, 'ITEM_USE', { seq: 8, slotIndex: 0 }); // gold_chip active
  await h2.game.handleAction(sid2, 'CUTSCENE_END', { seq: 9 });
  h2.setCards([rFloat(3), 0.1]); // LOSE on HIGH!
  const dualFail = await h2.game.handleAction(sid2, 'PREDICT', { seq: 10, choice: 'HIGH' });
  assert.equal(dualFail.body.outcome, 'LOSE');
  assert.equal(dualFail.body.blackDicePenaltyLostVault, 63); // 105 - 42
  assert.equal(dualFail.body.goldChipPenaltyLostVault, 21); // 42 - 21
  assert.equal(dualFail.body.session.vault, 21);
  assert.ok(dualFail.body.session.vault >= 0);

  h.db.close();
  h2.db.close();
});

test('Old Phone: zero rank/suit leakage in JSON & Joker excluded from sequence count', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 1000);

  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'old_phone' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });

  // Reserve offset = 1 (the 1st upcoming NORMAL card!): secret card = 13 (K♥, HIGH_BAND)
  h.setItems([0.0]); // available[0] = offset 1
  h.setCards([rFloat(13), 0.4]); // suit index 1 = '♥'
  const usePhone = await h.game.handleAction(sid, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(usePhone.body.effect.offset, 1);
  assert.equal(usePhone.body.effect.band, 'HIGH_BAND');

  // Strict anti-cheat check: serialized JSON must NEVER contain rank 13 or committedRank/phoneCommitments
  const rawJson = JSON.stringify(usePhone.body);
  assert.equal(rawJson.includes('phoneCommitments'), false);
  assert.equal(rawJson.includes('"rank":13'), false);
  assert.equal(rawJson.includes('committedRank'), false);

  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 5 });

  // Now JOKER triggers right before normal card #1!
  // Joker must NOT consume or shift the reserved 1st normal card!
  h.setJoker([0.001]); // < 0.02 -> JOKER triggers!
  h.setCards([rFloat(6), 0.0]); // fresh table card after Joker = 6♠
  const jokerTurn = await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(jokerTurn.body.outcome, 'JOKER');
  // Hint must STILL be unfulfilled with drawsAhead === 1!
  assert.equal(jokerTurn.body.session.effects.phoneHints.length, 1);
  assert.equal(jokerTurn.body.session.effects.phoneHints[0].drawsAhead, 1);
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 7 });

  // Next prediction (1st normal card draw): deals committed rank 13 (K♥)!
  h.setJoker([0.99]);
  h.setCards([rFloat(2), 0.0]); // ignored because committed card takes priority
  const normalDraw1 = await h.game.handleAction(sid, 'PREDICT', { seq: 8, choice: 'HIGH' });
  assert.equal(normalDraw1.body.outcome, 'WIN');
  assert.equal(normalDraw1.body.nextCard.rank, 13);
  assert.equal(getCardBand(normalDraw1.body.nextCard.rank), 'HIGH_BAND');
  assert.equal(normalDraw1.body.session.effects.phoneHints.length, 0);
  h.db.close();
});

test('Rusty Coin: Old Phone priority, normal 90:10 without PUSH + original difficulty d, and A/2 no-lose-card safety exception', async () => {
  // 1) Old Phone priority over active Rusty Coin TAILS
  const h1 = createHarness(8);
  const sid1 = await h1.startMainWithTickets(100, 0);
  await h1.game.handleAction(sid1, 'STORE_ENTER', { seq: 1 });
  await h1.game.handleAction(sid1, 'STORE_BUY', { seq: 2, itemId: 'old_phone' });
  await h1.game.handleAction(sid1, 'STORE_BUY', { seq: 3, itemId: 'rusty_coin' });
  await h1.game.handleAction(sid1, 'STORE_EXIT', { seq: 4 });

  // Reserve offset 2 -> rank 14 (A♠)
  h1.setItems([0.25]); // offset 2
  h1.setCards([rFloat(14), 0.0]);
  await h1.game.handleAction(sid1, 'ITEM_USE', { seq: 5, slotIndex: 0 });
  await h1.game.handleAction(sid1, 'CUTSCENE_END', { seq: 6 });

  // Draw 1 (normal card -> rank 7)
  h1.setCards([rFloat(7), 0.0]);
  await h1.game.handleAction(sid1, 'PREDICT', { seq: 7, choice: 'LOW' });

  // Activate Rusty Coin TAILS (90% lose!) right before reserved draw 2
  h1.setItems([0.8]); // >= 0.4 -> TAILS
  const rcTails = await h1.game.handleAction(sid1, 'ITEM_USE', { seq: 8, slotIndex: 0 });
  assert.equal(rcTails.body.effect.face, 'TAILS');
  await h1.game.handleAction(sid1, 'CUTSCENE_END', { seq: 9 });

  // Draw 2 is phone-committed (A♠): MUST deal A♠ (WIN on HIGH) and skip Rusty Coin TAILS!
  h1.setItems([0.99]); // would lose under TAILS if coin ran
  const phoneBeatCoin = await h1.game.handleAction(sid1, 'PREDICT', { seq: 10, choice: 'HIGH' });
  assert.equal(phoneBeatCoin.body.nextCard.rank, 14);
  assert.equal(phoneBeatCoin.body.outcome, 'WIN');

  // Now current card is 14 (A), choice MUST be LOW, and TAILS is STILL active!
  // Exception 3: On A (LOW) with TAILS active, server performs normal 1/13 uniform draw (e.g. rank 5 -> WIN, or rank 14 -> PUSH, never crashes or forces 90% PUSH!)
  h1.setCards([rFloat(5), 0.0]);
  const tailsOnAce = await h1.game.handleAction(sid1, 'PREDICT', { seq: 11, choice: 'LOW' });
  assert.equal(tailsOnAce.body.nextCard.rank, 5);
  assert.equal(tailsOnAce.body.outcome, 'WIN');
  h1.db.close();

  // 2) HEADS on rank 2 (HIGH) in the 10% non-win branch + original difficulty d check on rank 13 (K HIGH -> d=3.0)
  const h2 = createHarness(2); // starts on rank 2!
  const sid2 = await h2.startMainWithTickets(100, 0);
  await h2.game.handleAction(sid2, 'STORE_ENTER', { seq: 1 });
  await h2.game.handleAction(sid2, 'STORE_BUY', { seq: 2, itemId: 'rusty_coin' });
  await h2.game.handleAction(sid2, 'STORE_EXIT', { seq: 3 });

  h2.setItems([0.1, 0.95]); // 0.1 -> HEADS; 0.95 >= 0.90 -> 10% non-win branch on rank 2 HIGH!
  const rcHeads = await h2.game.handleAction(sid2, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(rcHeads.body.effect.face, 'HEADS');
  await h2.game.handleAction(sid2, 'CUTSCENE_END', { seq: 5 });

  // Safe fallback uniform draw -> rank 13 (K)
  h2.setCards([rFloat(13), 0.0]);
  const safeAceTwo = await h2.game.handleAction(sid2, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(safeAceTwo.body.nextCard.rank, 13);
  assert.equal(safeAceTwo.body.outcome, 'WIN');

  // Next draw from rank 13 (K) HIGH under HEADS 90% win: original difficulty d = 3.0 MUST still apply!
  // streak 1 -> 2: deltaM = 2 - 1.5 = 0.5, d = 3.0 -> gain = round5(100 * 0.5 * 3.0) = 150!
  h2.setItems([0.2]); // < 0.9 -> WIN (only winRank > 13 is 14)
  h2.setCards([0.0, 0.0]);
  const kHighWin = await h2.game.handleAction(sid2, 'PREDICT', { seq: 7, choice: 'HIGH' });
  assert.equal(kHighWin.body.outcome, 'WIN');
  assert.equal(kHighWin.body.nextCard.rank, 14);
  assert.equal(kHighWin.body.gain, 150);
  h2.db.close();
});

test('Joker Trap latest rules: 0% below 400, +2% up to 20% cap, 0% if vault drops <400, 90% floor wipe keeping POT/streak/dice/chip, and fixed 2% post-trigger', async () => {
  const h = createHarness(8);
  const sid = await h.startMainWithTickets(100, 200);

  // 1) Vault 200..399 (< 400): 0% chance and no accumulation even if jokerRng = 0.0!
  let seq = 1;
  for (const v of [200, 250, 399]) {
    await h.db.prepare('UPDATE sessions SET vault = ? WHERE id = ?').bind(v, sid).run();
    h.setJoker([0.0]);
    const cur = (await h.game.syncSession(sid)).body.session.currentCard.rank;
    h.setCards([rFloat(cur < 14 ? 14 : 2), 0.1]);
    const below400 = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: cur < 14 ? 'HIGH' : 'LOW' });
    assert.equal(below400.body.outcome, 'WIN');
    assert.equal(below400.body.session.effects.jokerProbPercent, 0);
    assert.equal(below400.body.session.effects.jokerArmed, false);
  }

  // 1b) Exactly 400 -> armed: first draw +2%, second +4%
  await h.db.prepare('UPDATE sessions SET vault = 400 WHERE id = ?').bind(sid).run();
  assert.equal((await h.game.syncSession(sid)).body.session.effects.jokerArmed, true);
  for (const pct of [2, 4]) {
    h.setJoker([0.99]);
    const cur = (await h.game.syncSession(sid)).body.session.currentCard.rank;
    h.setCards([rFloat(8), 0.1]);
    const at400 = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: cur < 14 ? 'HIGH' : 'LOW' });
    assert.notEqual(at400.body.outcome, 'JOKER');
    assert.equal(at400.body.session.effects.jokerProbPercent, pct);
  }
  // reset accumulated probability for the cap check below
  const st = await h.db.prepare('SELECT state_json FROM sessions WHERE id = ?').bind(sid).first();
  const parsed = JSON.parse(st.state_json);
  parsed.jokerProb = 0;
  await h.db.prepare('UPDATE sessions SET state_json = ? WHERE id = ?').bind(JSON.stringify(parsed), sid).run();

  // 2) Raise vault to 2500 -> pre-trigger accumulates +2% per draw and caps at 20% (10+ draws)
  await h.db.prepare('UPDATE sessions SET vault = 2500 WHERE id = ?').bind(sid).run();
  for (let step = 1; step <= 12; step++) {
    h.setJoker([0.99]); // no trigger
    const cur = (await h.game.syncSession(sid)).body.session.currentCard.rank;
    const choice = cur < 14 ? 'HIGH' : 'LOW';
    h.setCards([rFloat(8), 0.1]);
    const res = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice });
    const expectedPct = Math.min(20, step * 2);
    assert.equal(res.body.session.effects.jokerProbPercent, expectedPct);
  }

  // 3) If vault temporarily drops < 400 (e.g. 399 after a -5% failure) before 1st trigger, prob is 0%!
  await h.db.prepare('UPDATE sessions SET vault = 399 WHERE id = ?').bind(sid).run();
  assert.equal((await h.game.syncSession(sid)).body.session.effects.jokerProbPercent, 0);
  h.setJoker([0.0]); // would trigger if > 0%
  h.setCards([rFloat(10), 0.1]);
  const dipped = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: 'HIGH' });
  assert.equal(dipped.body.outcome, 'WIN');

  // 4) Restore vault to 4555, arm Gold Chip & Black Dice, then trigger Joker!
  //    Verify: vault = Math.floor(4555 * 0.1) = 455 (>= 400!), POT & streak preserved, Gold Chip & Black Dice preserved!
  await h.db.prepare('UPDATE sessions SET vault = 4555, tickets = 100 WHERE id = ?').bind(sid).run();
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: seq++ });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: seq++, itemId: 'gold_chip' });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: seq++, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: seq++ });

  await h.game.handleAction(sid, 'ITEM_USE', { seq: seq++, slotIndex: 0 }); // gold_chip
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: seq++ });

  const beforeJoker = (await h.game.syncSession(sid)).body.session;
  const potBefore = beforeJoker.pot;
  const streakBefore = beforeJoker.streak;

  h.setJoker([0.01]); // < 0.20 -> triggers 1st Joker!
  h.setCards([rFloat(7), 0.2]);
  const trig = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: 'LOW' });
  assert.equal(trig.body.outcome, 'JOKER');
  assert.equal(trig.body.session.vault, 455); // Math.floor(4555 * 0.1) = 455
  assert.equal(trig.body.session.pot, potBefore); // POT preserved!
  assert.equal(trig.body.session.streak, streakBefore); // streak preserved!
  assert.equal(trig.body.session.effects.goldChipActive, true); // Gold Chip preserved without -50% wipe!
  assert.equal(trig.body.session.timer.cutscenePaused, true);
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: seq++ });

  // 5) Post-trigger rule: vault = 455 (>= 400) -> fixed 2% (does NOT accumulate to 4% on subsequent draws!)
  assert.equal((await h.game.syncSession(sid)).body.session.effects.jokerProbPercent, 2);
  h.setJoker([0.03]); // 0.03 > 0.02 (would trigger if prob had risen to 4%, must NOT trigger at fixed 2%!)
  h.setCards([rFloat(11), 0.1]);
  const post1 = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: 'HIGH' });
  assert.notEqual(post1.body.outcome, 'JOKER');
  assert.equal(post1.body.session.effects.jokerProbPercent, 2); // still fixed 2%!

  // And if post-trigger vault drops into 200..399 -> 0%!
  for (const v of [399, 200]) {
    await h.db.prepare('UPDATE sessions SET vault = ? WHERE id = ?').bind(v, sid).run();
    assert.equal((await h.game.syncSession(sid)).body.session.effects.jokerProbPercent, 0);
    h.setJoker([0.0]);
    const cur = (await h.game.syncSession(sid)).body.session.currentCard.rank;
    h.setCards([rFloat(8), 0.1]);
    const postBelow400 = await h.game.handleAction(sid, 'PREDICT', { seq: seq++, choice: cur > 2 ? 'LOW' : 'HIGH' });
    assert.notEqual(postBelow400.body.outcome, 'JOKER');
  }

  // Back to >= 400 after the trigger -> fixed 2% again (not re-accumulating)
  await h.db.prepare('UPDATE sessions SET vault = 400 WHERE id = ?').bind(sid).run();
  assert.equal((await h.game.syncSession(sid)).body.session.effects.jokerProbPercent, 2);

  h.db.close();
});
