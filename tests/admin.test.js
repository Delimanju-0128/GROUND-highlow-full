import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyMigrations, createSqliteD1 } from '../local/d1-sqlite-adapter.js';
import { createPlayerWorker } from '../workers/player/src/index.js';
import { createAdminWorker } from '../workers/admin/src/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../migrations');

function setupWorkers() {
  const db = createSqliteD1(':memory:');
  applyMigrations(db, migrationsDir);
  let nowMs = 1_700_000_000_000;
  const player = createPlayerWorker({ now: () => nowMs });
  const admin = createAdminWorker({ now: () => nowMs });
  const playerEnv = { DB: db };
  const adminEnv = { DB: db, ADMIN_PASSWORD: 'ultra-secret-test-pw' };
  return {
    db,
    player,
    admin,
    playerEnv,
    adminEnv,
    advance(ms) {
      nowMs += ms;
    },
  };
}

test('Player Worker strictly isolates admin routes (returns 404)', async () => {
  const ctx = setupWorkers();
  for (const p of ['/admin', '/admin/index.html', '/api/admin/dashboard', '/api/admin/auth/login']) {
    const res = await ctx.player.fetch(new Request(`http://localhost:8787${p}`), ctx.playerEnv);
    assert.equal(res.status, 404, `Player Worker must 404 on ${p}`);
  }
  ctx.db.close();
});

test('Admin auth: 5 failed logins -> 1 min lock, 12h cookie session, logout', async () => {
  const ctx = setupWorkers();

  const unauth = await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/dashboard'), ctx.adminEnv);
  assert.equal(unauth.status, 401);

  for (let i = 0; i < 4; i++) {
    const r = await ctx.admin.fetch(
      new Request('http://localhost:8788/api/admin/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      }),
      ctx.adminEnv
    );
    assert.equal(r.status, 401);
  }

  const fifth = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    }),
    ctx.adminEnv
  );
  assert.equal(fifth.status, 429);

  const blockedCorrect = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'ultra-secret-test-pw' }),
    }),
    ctx.adminEnv
  );
  assert.equal(blockedCorrect.status, 429);

  ctx.advance(61_000);
  const okLogin = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'ultra-secret-test-pw' }),
    }),
    ctx.adminEnv
  );
  assert.equal(okLogin.status, 200);
  const setCookie = okLogin.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('ghl_admin_session='));
  assert.ok(setCookie.includes('Max-Age=43200'));
  const cookiePair = setCookie.split(';')[0];

  const dash = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie: cookiePair } }),
    ctx.adminEnv
  );
  assert.equal(dash.status, 200);

  ctx.advance(12 * 60 * 60 * 1000 + 1000);
  const expired = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie: cookiePair } }),
    ctx.adminEnv
  );
  assert.equal(expired.status, 401);
  ctx.db.close();
});

test('Admin payouts (LoL tier, coin count at pay moment, double-pay block, undo, cancel), entry_code settings, CSV BOM & reset', async () => {
  const ctx = setupWorkers();

  // Admin login first
  const loginRes = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'ultra-secret-test-pw' }),
    }),
    ctx.adminEnv
  );
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // Verify default settings (entry_code = GROUND, ranges = 1~3 / 1~10 / 1~35, 10 LoL tiers)
  const initSettings = await (
    await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/settings', { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(initSettings.settings.entry_code, 'GROUND');
  assert.equal(initSettings.settings.class_max, 10);
  assert.equal(initSettings.settings.number_max, 35);
  assert.equal(initSettings.gradeBoundaries[9].tier, '챌린저');
  assert.equal(initSettings.gradeBoundaries[9].min, 2800);
  assert.deepEqual(initSettings.settings.grade_coins, {
    1: 0,
    2: 0,
    3: 0,
    4: 1,
    5: 2,
    6: 3,
    7: 5,
    8: 8,
    9: 12,
    10: 20,
  });

  // Create entry via Player Worker with entryCode: 'GROUND'
  const entryRes = await (
    await ctx.player.fetch(
      new Request('http://localhost:8787/api/entry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grade: 2, classNo: 4, studentNo: 12, name: '최유진', entryCode: 'GROUND' }),
      }),
      ctx.playerEnv
    )
  ).json();
  assert.equal(entryRes.ok, true);

  // Waiting guest appears immediately in dashboard waitingEntries
  const dashWaiting = await (
    await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(dashWaiting.waitingEntries.length, 1);
  assert.equal(dashWaiting.waitingEntries[0].displayName, '20412_최유진');

  const mainRes = await (
    await ctx.player.fetch(
      new Request(`http://localhost:8787/api/entries/${entryRes.entry.id}/start-main`, {
        method: 'POST',
        // the phone sends back its server-issued device token (K6)
        headers: { 'x-device-token': entryRes.deviceToken },
      }),
      ctx.playerEnv
    )
  ).json();
  const sid = mainRes.session.id;

  await ctx.player.fetch(new Request(`http://localhost:8787/api/sessions/${sid}/begin`, { method: 'POST' }), ctx.playerEnv);
  await ctx.db.prepare('UPDATE sessions SET vault = 1740 WHERE id = ?').bind(sid).run(); // 1740 -> 8등급 마스터!
  ctx.advance(31_000);
  await ctx.player.fetch(new Request(`http://localhost:8787/api/sessions/${sid}/finish`, { method: 'POST' }), ctx.playerEnv);

  // Dashboard shows pending payout with LoL tier '마스터'
  const dash = await (
    await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(dash.pendingPayouts.length, 1);
  const payoutId = dash.pendingPayouts[0].id;
  assert.equal(dash.pendingPayouts[0].grade_level, 8);
  assert.equal(dash.pendingPayouts[0].grade_tier, '마스터');
  assert.equal(dash.pendingPayouts[0].grade_label, '8등급 · 마스터');

  // Update grade 8 coins from 8 -> 9 BEFORE clicking pay -> pay must record 9 coins!
  await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/settings', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ entry_code: 'GROUND26', entry_expiry_minutes: 45, grade_coins: { 8: 9, 10: 15 } }),
    }),
    ctx.adminEnv
  );

  const payRes = await ctx.admin.fetch(
    new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/pay`, { method: 'POST', headers: { cookie } }),
    ctx.adminEnv
  );
  assert.equal(payRes.status, 200);
  const payJson = await payRes.json();
  assert.equal(payJson.payout.coins, 9);

  // Second concurrent pay attempt rejected with 409 ALREADY_PAID
  const dupPay = await ctx.admin.fetch(
    new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/pay`, { method: 'POST', headers: { cookie } }),
    ctx.adminEnv
  );
  assert.equal(dupPay.status, 409);

  // Undo reverts to PENDING
  const undoRes = await (
    await ctx.admin.fetch(
      new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/undo`, { method: 'POST', headers: { cookie } }),
      ctx.adminEnv
    )
  ).json();
  assert.equal(undoRes.payout.status, 'PENDING');

  // Re-pay then test cancel without reason (400) and with reason (200)
  await ctx.admin.fetch(
    new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/pay`, { method: 'POST', headers: { cookie } }),
    ctx.adminEnv
  );
  const badCancel = await ctx.admin.fetch(
    new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/cancel`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ reason: '   ' }),
    }),
    ctx.adminEnv
  );
  assert.equal(badCancel.status, 400);

  const okCancel = await (
    await ctx.admin.fetch(
      new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/cancel`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ reason: '오지급 정정' }),
      }),
      ctx.adminEnv
    )
  ).json();
  assert.equal(okCancel.payout.status, 'CANCELLED');
  assert.equal(okCancel.payout.cancel_reason, '오지급 정정');

  // Session detail & UTF-8 BOM CSV export (includes LoL tier name '마스터')
  const detail = await (
    await ctx.admin.fetch(new Request(`http://localhost:8788/api/admin/sessions/${sid}`, { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(detail.ok, true);
  assert.equal(detail.session.grade_label, '8등급 · 마스터');
  assert.ok(detail.moves.length >= 2);

  const csvRes = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/export.csv', { headers: { cookie } }),
    ctx.adminEnv
  );
  const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const csvText = new TextDecoder('utf-8').decode(csvBytes);
  assert.match(csvText, /20412_최유진/);
  assert.match(csvText, /8등급 · 마스터/);

  // Empty entry_code rejected in settings update
  const badCodeUpdate = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/settings', {
      method: 'PUT',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ entry_code: '   ' }),
    }),
    ctx.adminEnv
  );
  assert.equal(badCodeUpdate.status, 400);

  // Reset requires correct password and returns backup CSV before clearing
  const badReset = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/reset', {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    }),
    ctx.adminEnv
  );
  assert.equal(badReset.status, 401);

  const okReset = await (
    await ctx.admin.fetch(
      new Request('http://localhost:8788/api/admin/reset', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'ultra-secret-test-pw' }),
      }),
      ctx.adminEnv
    )
  ).json();
  assert.equal(okReset.ok, true);
  assert.equal(okReset.backupCsv.startsWith('\uFEFF'), true);
  assert.match(okReset.backupCsv, /20412_최유진/);

  const afterReset = await (
    await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/records', { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(afterReset.sessions.length, 0);
  ctx.db.close();
});
