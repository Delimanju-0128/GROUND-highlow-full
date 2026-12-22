// Section 4.2 / 20.2 (김찬호 확정): every ordinary prediction failure resets pot/streak AND
// cuts the vault to Math.floor(vault * 0.95). Black Dice (60%) / Gold Chip (50%) penalty turns
// replace the 5% (no stacking). PUSH is not a failure. Applies in PRACTICE and under Rusty Coin TAILS.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createGameService } from '../workers/player/src/game-service.js';
import { withDeviceTokens } from './helpers/device-client.js';
import { applyFailVaultCut } from '../shared/rules.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');
const rFloat = (rank) => (rank - 2 + 0.01) / 13;

function createHarness(initialRank = 8) {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let cardQueue = [rFloat(initialRank), 0.1];
  let itemQueue = [];
  const game = withDeviceTokens(createGameService(db, {
    now: () => 1_700_000_000_000,
    rng: () => (cardQueue.length > 0 ? cardQueue.shift() : rFloat(8)),
    itemRng: () => (itemQueue.length > 0 ? itemQueue.shift() : 0.5),
    jokerRng: () => 0.99,
  }));
  return {
    db,
    game,
    setCards(arr) { cardQueue = [...arr]; },
    setItems(arr) { itemQueue = [...arr]; },
    async start(mode, { tickets = 100, vault = 0, pot = null, streak = null } = {}) {
      const e = await game.createEntry({ grade: 1, classNo: 1, studentNo: 1, name: '테스터', entryCode: 'GROUND' });
      const s = await game.startSession(e.body.entry.id, mode);
      const sid = s.body.session.id;
      await game.beginSession(sid);
      await db.prepare('UPDATE sessions SET tickets = ?, vault = ? WHERE id = ?').bind(tickets, vault, sid).run();
      if (pot !== null) await db.prepare('UPDATE sessions SET pot = ?, streak = ? WHERE id = ?').bind(pot, streak ?? 0, sid).run();
      return sid;
    },
  };
}

test('applyFailVaultCut: floor(vault * 0.95), integer-exact, never below 0', () => {
  assert.equal(applyFailVaultCut(1000), 950);
  assert.equal(applyFailVaultCut(250), 237); // 237.5 -> 237
  assert.equal(applyFailVaultCut(20), 19); // float 0.95*20 = 18.999.. must still be 19
  assert.equal(applyFailVaultCut(19), 18); // 18.05 -> 18
  assert.equal(applyFailVaultCut(1), 0); // 0.95 -> 0
  assert.equal(applyFailVaultCut(0), 0);
  assert.equal(applyFailVaultCut(-5), 0);
});

test('MAIN: ordinary LOSE resets pot/streak and cuts vault 5% (floor); repeated failures compound; 0 stays 0', async () => {
  const h = createHarness(8);
  const sid = await h.start('MAIN', { vault: 1000, pot: 300, streak: 2 });

  h.setCards([rFloat(4), 0.1]); // HIGH on 8 -> 4 = LOSE
  const r1 = await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  assert.equal(r1.body.outcome, 'LOSE');
  assert.equal(r1.body.session.pot, 100);
  assert.equal(r1.body.session.streak, 0);
  assert.equal(r1.body.failPenaltyLostVault, 50);
  assert.equal(r1.body.vaultLost, 50);
  assert.equal(r1.body.session.vault, 950);

  h.setCards([rFloat(9), 0.1]); // LOW on 4 -> 9 = LOSE
  const r2 = await h.game.handleAction(sid, 'PREDICT', { seq: 2, choice: 'LOW' });
  assert.equal(r2.body.outcome, 'LOSE');
  assert.equal(r2.body.session.vault, 902); // floor(902.5)
  assert.equal(r2.body.failPenaltyLostVault, 48);

  // Move log records the cut
  const mv = await h.db.prepare('SELECT vault_before, vault_after, details_json FROM moves WHERE session_id = ? AND seq = 2').bind(sid).first();
  assert.equal(mv.vault_before, 950);
  assert.equal(mv.vault_after, 902);
  assert.equal(JSON.parse(mv.details_json).failPenaltyLostVault, 48);

  // vault 0 -> stays 0
  await h.db.prepare('UPDATE sessions SET vault = 0 WHERE id = ?').bind(sid).run();
  h.setCards([rFloat(3), 0.1]); // HIGH on 9 -> 3 = LOSE
  const r3 = await h.game.handleAction(sid, 'PREDICT', { seq: 3, choice: 'HIGH' });
  assert.equal(r3.body.outcome, 'LOSE');
  assert.equal(r3.body.session.vault, 0);
  assert.equal(r3.body.failPenaltyLostVault, 0);
  h.db.close();
});

test('PUSH and WIN never cut the vault', async () => {
  const h = createHarness(8);
  const sid = await h.start('MAIN', { vault: 1000 });
  h.setCards([rFloat(8), 0.2]);
  const push = await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  assert.equal(push.body.outcome, 'PUSH');
  assert.equal(push.body.failPenaltyLostVault, 0);
  assert.equal(push.body.session.vault, 1000);
  h.setCards([rFloat(10), 0.2]);
  const win = await h.game.handleAction(sid, 'PREDICT', { seq: 2, choice: 'HIGH' });
  assert.equal(win.body.outcome, 'WIN');
  assert.equal(win.body.session.vault, 1000);
  h.db.close();
});

test('Black Dice lock LOSE: only the 60% penalty (no extra 5%)', async () => {
  const h = createHarness(8);
  const sid = await h.start('MAIN', { vault: 1000 });
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'black_dice' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });
  h.setItems([0.3]);
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 5 });
  h.setCards([rFloat(10), 0.1]);
  const w = await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(w.body.session.effects.diceLockWinsNeeded, 2);

  h.setCards([rFloat(3), 0.1]);
  const lose = await h.game.handleAction(sid, 'PREDICT', { seq: 7, choice: 'HIGH' });
  assert.equal(lose.body.outcome, 'LOSE');
  assert.equal(lose.body.blackDicePenaltyLostVault, 600);
  assert.equal(lose.body.failPenaltyLostVault, 0);
  assert.equal(lose.body.session.vault, 400); // not 380
  h.db.close();
});

test('Gold Chip LOSE: only the 50% penalty (no extra 5%)', async () => {
  const h = createHarness(8);
  const sid = await h.start('MAIN', { vault: 1000 });
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'gold_chip' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });
  await h.game.handleAction(sid, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 5 });
  h.setCards([rFloat(4), 0.1]);
  const lose = await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(lose.body.outcome, 'LOSE');
  assert.equal(lose.body.goldChipPenaltyLostVault, 500);
  assert.equal(lose.body.failPenaltyLostVault, 0);
  assert.equal(lose.body.session.vault, 500); // not 475
  h.db.close();
});

test('Rusty Coin TAILS failure also cuts 5% each time', async () => {
  const h = createHarness(8);
  const sid = await h.start('MAIN', { vault: 1000 });
  await h.game.handleAction(sid, 'STORE_ENTER', { seq: 1 });
  await h.game.handleAction(sid, 'STORE_BUY', { seq: 2, itemId: 'rusty_coin' });
  await h.game.handleAction(sid, 'STORE_EXIT', { seq: 3 });
  h.setItems([0.9]); // >= 0.40 -> TAILS
  const coin = await h.game.handleAction(sid, 'ITEM_USE', { seq: 4, slotIndex: 0 });
  assert.equal(coin.body.effect.face, 'TAILS');
  await h.game.handleAction(sid, 'CUTSCENE_END', { seq: 5 });

  h.setItems([0.5]); // >= 0.10 -> lose branch
  h.setCards([0.99, 0.0]); // last of lose ranks 2..7 -> 7
  const l1 = await h.game.handleAction(sid, 'PREDICT', { seq: 6, choice: 'HIGH' });
  assert.equal(l1.body.outcome, 'LOSE');
  assert.equal(l1.body.nextCard.rank, 7);
  assert.equal(l1.body.session.vault, 950);
  h.setItems([0.5]);
  h.setCards([0.0, 0.0]); // LOW on 7, lose ranks 8..14 -> 8
  const l2 = await h.game.handleAction(sid, 'PREDICT', { seq: 7, choice: 'LOW' });
  assert.equal(l2.body.outcome, 'LOSE');
  assert.equal(l2.body.session.vault, 902);
  h.db.close();
});

test('PRACTICE: ordinary LOSE cuts the practice vault 5% too', async () => {
  const h = createHarness(8);
  const sid = await h.start('PRACTICE', { vault: 500 });
  h.setCards([rFloat(4), 0.1]);
  const lose = await h.game.handleAction(sid, 'PREDICT', { seq: 1, choice: 'HIGH' });
  assert.equal(lose.body.outcome, 'LOSE');
  assert.equal(lose.body.session.mode, 'PRACTICE');
  assert.equal(lose.body.failPenaltyLostVault, 25);
  assert.equal(lose.body.session.vault, 475);
  h.db.close();
});
