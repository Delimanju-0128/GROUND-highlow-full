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

  // Unauthenticated request rejected
  const unauth = await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/dashboard'), ctx.adminEnv);
  assert.equal(unauth.status, 401);

  // 4 wrong logins -> 401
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

  // 5th wrong login -> 429 locked for 1 minute
  const fifth = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    }),
    ctx.adminEnv
  );
  assert.equal(fifth.status, 429);

  // Even correct password blocked during 1 minute lock
  const blockedCorrect = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'ultra-secret-test-pw' }),
    }),
    ctx.adminEnv
  );
  assert.equal(blockedCorrect.status, 429);

  // Advance 61s -> lock expires -> login succeeds with 12h cookie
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

  // Authenticated request works
  const dash = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie: cookiePair } }),
    ctx.adminEnv
  );
  assert.equal(dash.status, 200);

  // Advance 12 hours + 1s -> cookie expires
  ctx.advance(12 * 60 * 60 * 1000 + 1000);
  const expired = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie: cookiePair } }),
    ctx.adminEnv
  );
  assert.equal(expired.status, 401);
  ctx.db.close();
});

test('Admin payouts (pay/undo/cancel with mandatory reason), records, CSV BOM, settings & reset', async () => {
  const ctx = setupWorkers();

  // Create & finish a MAIN session via Player Worker
  const entryRes = await (
    await ctx.player.fetch(
      new Request('http://localhost:8787/api/entry', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ grade: 2, classNo: 4, studentNo: 12, name: '최유진' }),
      }),
      ctx.playerEnv
    )
  ).json();

  const mainRes = await (
    await ctx.player.fetch(
      new Request(`http://localhost:8787/api/entries/${entryRes.entry.id}/start-main`, { method: 'POST' }),
      ctx.playerEnv
    )
  ).json();
  const sid = mainRes.session.id;

  await ctx.player.fetch(new Request(`http://localhost:8787/api/sessions/${sid}/begin`, { method: 'POST' }), ctx.playerEnv);
  await ctx.db.prepare('UPDATE sessions SET vault = 850 WHERE id = ?').bind(sid).run();
  ctx.advance(31_000);
  await ctx.player.fetch(new Request(`http://localhost:8787/api/sessions/${sid}/finish`, { method: 'POST' }), ctx.playerEnv);

  // Admin login
  const loginRes = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'ultra-secret-test-pw' }),
    }),
    ctx.adminEnv
  );
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  // Dashboard shows pending payout
  const dash = await (
    await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/dashboard', { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(dash.pendingPayouts.length, 1);
  const payoutId = dash.pendingPayouts[0].id;
  assert.equal(dash.pendingPayouts[0].grade_level, 6); // 850 -> grade 6

  // Mark paid
  const payRes = await ctx.admin.fetch(
    new Request(`http://localhost:8788/api/admin/payouts/${payoutId}/pay`, { method: 'POST', headers: { cookie } }),
    ctx.adminEnv
  );
  assert.equal(payRes.status, 200);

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

  // Session detail & UTF-8 BOM CSV export
  const detail = await (
    await ctx.admin.fetch(new Request(`http://localhost:8788/api/admin/sessions/${sid}`, { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(detail.ok, true);
  assert.ok(detail.moves.length >= 2);

  const csvRes = await ctx.admin.fetch(
    new Request('http://localhost:8788/api/admin/export.csv', { headers: { cookie } }),
    ctx.adminEnv
  );
  const csvBytes = new Uint8Array(await csvRes.arrayBuffer());
  assert.deepEqual(Array.from(csvBytes.slice(0, 3)), [0xef, 0xbb, 0xbf]);
  const csvText = new TextDecoder('utf-8').decode(csvBytes);
  assert.match(csvText, /20412_최유진/);

  // Update settings
  const putSet = await (
    await ctx.admin.fetch(
      new Request('http://localhost:8788/api/admin/settings', {
        method: 'PUT',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ entry_expiry_minutes: 45, grade_coins: { 10: 15 } }),
      }),
      ctx.adminEnv
    )
  ).json();
  assert.equal(putSet.settings.entry_expiry_minutes, 45);
  assert.equal(putSet.settings.grade_coins[10], 15);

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

  // Operational tables cleared
  const afterReset = await (
    await ctx.admin.fetch(new Request('http://localhost:8788/api/admin/records', { headers: { cookie } }), ctx.adminEnv)
  ).json();
  assert.equal(afterReset.sessions.length, 0);
  ctx.db.close();
});
