import { ADMIN_AUTH_CONFIG, GAME_CONFIG, GRADE_BOUNDARIES } from '../../../shared/config.js';
import {
  buildUtf8BomCsv,
  confirmCodeOf,
  formatGradeLabel,
  getGradeTierName,
  normalizeEntryCode,
} from '../../../shared/rules.js';
import {
  ensureAllowanceRow,
  getRawSetting,
  loadSettings,
  recordAdminLog,
  saveSetting,
} from '../../../shared/db-helpers.js';

const AUTH_STATE_KEY = '_admin_auth_state';

function timingSafeEqualStr(a, b) {
  const enc = new TextEncoder();
  const ba = enc.encode(String(a ?? ''));
  const bb = enc.encode(String(b ?? ''));
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function base64UrlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlDecode(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function hmacSign(secret, data) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(data));
  return base64UrlEncode(new Uint8Array(sig));
}

function getCookieSecret(env) {
  return env.ADMIN_COOKIE_SECRET || `${env.ADMIN_PASSWORD || ''}:ground-highlow-admin-v14`;
}

export async function createSessionCookieToken(env, nowMs) {
  const exp = nowMs + ADMIN_AUTH_CONFIG.sessionTtlSeconds * 1000;
  const nonceBytes = crypto.getRandomValues(new Uint8Array(12));
  const payload = JSON.stringify({ exp, nonce: base64UrlEncode(nonceBytes) });
  const encoded = base64UrlEncode(new TextEncoder().encode(payload));
  const sig = await hmacSign(getCookieSecret(env), encoded);
  return `${encoded}.${sig}`;
}

export async function verifySessionCookieToken(env, token, nowMs) {
  if (!token || typeof token !== 'string' || !env.ADMIN_PASSWORD) return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encoded, sig] = parts;
  const expected = await hmacSign(getCookieSecret(env), encoded);
  if (!timingSafeEqualStr(sig, expected)) return false;
  try {
    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(encoded)));
    return typeof payload.exp === 'number' && payload.exp > nowMs;
  } catch {
    return false;
  }
}

export function parseCookieHeader(cookieHeader, name) {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === name) return decodeURIComponent(v);
  }
  return null;
}

function estimateRemainingMs(sessionRow, nowMs) {
  try {
    const state = JSON.parse(sessionRow.state_json);
    const clock = state.clock;
    if (!clock) return 0;
    if (sessionRow.status === 'READY') return Math.max(0, Math.round(clock.remainingMs));
    if (sessionRow.status === 'FINISHED') return 0;
    let dt = Math.max(0, nowMs - clock.lastTickAt);
    if (clock.cutscenePaused) {
      if (nowMs <= clock.cutsceneMaxUntil) return Math.max(0, Math.round(clock.remainingMs));
      dt = Math.max(0, nowMs - clock.cutsceneMaxUntil);
    }
    const freeze = clock.freezeMs || 0;
    if (freeze > 0) {
      const used = Math.min(freeze, dt);
      dt -= used;
    }
    const rate = clock.inStore ? 0.5 : 1.0;
    return Math.max(0, Math.round(clock.remainingMs - dt * rate));
  } catch {
    return 0;
  }
}

function enrichGradeFields(row) {
  if (!row) return row;
  const gradeLevel = Number(row.grade_level) || 1;
  return {
    ...row,
    grade_tier: getGradeTierName(gradeLevel),
    grade_label: formatGradeLabel(gradeLevel),
    confirm_code: row.session_id ? confirmCodeOf(row.session_id) : undefined,
  };
}

export function createAdminService(db, env, deps = {}) {
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());

  async function getAuthState() {
    const raw = await getRawSetting(db, AUTH_STATE_KEY);
    return {
      failedCount: Number(raw?.failedCount) || 0,
      lockedUntil: Number(raw?.lockedUntil) || 0,
    };
  }

  async function setAuthState(state, nowMs) {
    await saveSetting(db, AUTH_STATE_KEY, state, nowMs);
  }

  async function buildRecordsCsv() {
    const rowsRes = await db
      .prepare(
        `SELECT s.id, s.mode, s.status, s.student_id, s.display_name, s.practice_index,
                s.final_score, s.grade_level, s.max_streak, s.draw_count, s.tickets,
                s.started_at, s.ended_at, s.created_at,
                p.coins AS payout_coins, p.status AS payout_status,
                p.paid_at, p.cancelled_at, p.cancel_reason
         FROM sessions s
         LEFT JOIN payouts p ON p.session_id = s.id
         ORDER BY s.created_at DESC`
      )
      .all();

    const headers = [
      '세션ID',
      '모드',
      '상태',
      '학번',
      '표시이름',
      '연습회차',
      '최종점수',
      '등급',
      '티어',
      '최대연승',
      '드로우수',
      '티켓',
      '지급코인',
      '지급상태',
      '지급시각',
      '취소사유',
      '생성시각',
    ];

    const formatTs = (ms) => (ms ? new Date(ms).toISOString() : '');

    const rows = (rowsRes.results || []).map((r) => [
      r.id,
      r.mode === 'MAIN' ? '본게임' : '연습',
      r.status,
      r.student_id,
      r.display_name,
      r.practice_index ?? '',
      r.final_score,
      formatGradeLabel(r.grade_level),
      getGradeTierName(r.grade_level),
      r.max_streak,
      r.draw_count,
      r.tickets,
      r.payout_coins ?? '',
      r.payout_status ?? '',
      formatTs(r.paid_at),
      r.cancel_reason ?? '',
      formatTs(r.created_at),
    ]);

    return buildUtf8BomCsv(headers, rows);
  }

  return {
    async authStatus(request) {
      const nowMs = now();
      const token = parseCookieHeader(request.headers.get('cookie'), ADMIN_AUTH_CONFIG.cookieName);
      const authenticated = await verifySessionCookieToken(env, token, nowMs);
      const authState = await getAuthState();
      const remainingLockMs = Math.max(0, authState.lockedUntil - nowMs);
      return {
        status: 200,
        body: {
          ok: true,
          authenticated,
          configured: Boolean(env.ADMIN_PASSWORD),
          locked: remainingLockMs > 0,
          remainingLockMs,
          failedCount: authState.failedCount,
        },
      };
    },

    async login(password, isHttps = false) {
      const nowMs = now();
      if (!env.ADMIN_PASSWORD) {
        return {
          status: 503,
          body: { ok: false, code: 'ADMIN_NOT_CONFIGURED', message: '관리자 비밀번호가 설정되지 않았습니다.' },
        };
      }

      const authState = await getAuthState();
      if (authState.lockedUntil > nowMs) {
        const remainingSeconds = Math.ceil((authState.lockedUntil - nowMs) / 1000);
        return {
          status: 429,
          body: {
            ok: false,
            code: 'LOGIN_LOCKED',
            message: `로그인 5회 실패로 잠겼어요. ${remainingSeconds}초 후 다시 시도해 주세요.`,
            remainingLockMs: authState.lockedUntil - nowMs,
          },
        };
      }

      if (!timingSafeEqualStr(password, env.ADMIN_PASSWORD)) {
        const nextFailed = authState.failedCount + 1;
        let lockedUntil = 0;
        let message = `비밀번호가 틀렸어요 (${nextFailed}/${ADMIN_AUTH_CONFIG.maxFailedAttempts}).`;
        if (nextFailed >= ADMIN_AUTH_CONFIG.maxFailedAttempts) {
          lockedUntil = nowMs + ADMIN_AUTH_CONFIG.lockDurationMs;
          message = '로그인 5회 연속 실패로 1분간 잠겼어요.';
        }
        await setAuthState(
          { failedCount: nextFailed >= ADMIN_AUTH_CONFIG.maxFailedAttempts ? 0 : nextFailed, lockedUntil },
          nowMs
        );
        await recordAdminLog(db, 'LOGIN_FAILED', null, { attempt: nextFailed, locked: lockedUntil > 0 }, nowMs);
        return {
          status: lockedUntil > 0 ? 429 : 401,
          body: {
            ok: false,
            code: lockedUntil > 0 ? 'LOGIN_LOCKED' : 'INVALID_PASSWORD',
            message,
            remainingLockMs: Math.max(0, lockedUntil - nowMs),
          },
        };
      }

      // Success
      await setAuthState({ failedCount: 0, lockedUntil: 0 }, nowMs);
      await recordAdminLog(db, 'LOGIN_SUCCESS', null, null, nowMs);

      const token = await createSessionCookieToken(env, nowMs);
      const securePart = isHttps ? '; Secure' : '';
      const cookie = `${ADMIN_AUTH_CONFIG.cookieName}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ADMIN_AUTH_CONFIG.sessionTtlSeconds}${securePart}`;

      return {
        status: 200,
        headers: { 'set-cookie': cookie },
        body: { ok: true, authenticated: true },
      };
    },

    async logout(isHttps = false) {
      const securePart = isHttps ? '; Secure' : '';
      const cookie = `${ADMIN_AUTH_CONFIG.cookieName}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${securePart}`;
      return {
        status: 200,
        headers: { 'set-cookie': cookie },
        body: { ok: true },
      };
    },

    async isAuthenticated(request) {
      const nowMs = now();
      const token = parseCookieHeader(request.headers.get('cookie'), ADMIN_AUTH_CONFIG.cookieName);
      return verifySessionCookieToken(env, token, nowMs);
    },

    async getDashboard() {
      const nowMs = now();
      const settings = await loadSettings(db);

      const liveRows = await db
        .prepare(
          `SELECT * FROM sessions
           WHERE status IN ('READY', 'ACTIVE')
           ORDER BY created_at DESC LIMIT 50`
        )
        .all();

      const liveSessions = (liveRows.results || []).map((s) => ({
        id: s.id,
        studentId: s.student_id,
        displayName: s.display_name,
        mode: s.mode,
        status: s.status,
        practiceIndex: s.practice_index,
        vault: s.vault,
        pot: s.pot,
        streak: s.streak,
        tickets: s.tickets,
        remainingMs: estimateRemainingMs(s, nowMs),
        createdAt: s.created_at,
      }));

      // Also include guests who passed entry code & student ID and are currently in the waiting room
      const waitingRows = await db
        .prepare(
          `SELECT e.*, COALESCE(a.practice_plays_used, 0) AS practice_used
           FROM entries e
           LEFT JOIN allowances a ON a.student_id = e.student_id
           WHERE e.status = 'WAITING' AND e.active_session_id IS NULL AND e.expires_at > ?
           ORDER BY e.created_at DESC LIMIT 50`
        )
        .bind(nowMs)
        .all();

      const waitingEntries = (waitingRows.results || []).map((e) => ({
        id: e.id,
        studentId: e.student_id,
        displayName: e.display_name,
        practiceUsed: e.practice_used,
        maxPractice: GAME_CONFIG.maxPracticePlays,
        expiresAt: e.expires_at,
        createdAt: e.created_at,
      }));

      const pendingRes = await db
        .prepare(`SELECT * FROM payouts WHERE status = 'PENDING' ORDER BY created_at ASC`)
        .all();

      const paidRes = await db
        .prepare(`SELECT * FROM payouts WHERE status = 'PAID' ORDER BY paid_at DESC LIMIT 100`)
        .all();

      const cancelledRes = await db
        .prepare(`SELECT * FROM payouts WHERE status = 'CANCELLED' ORDER BY cancelled_at DESC LIMIT 50`)
        .all();

      const blockedRes = await db
        .prepare(`SELECT * FROM blocked_attempts WHERE resolved = 0 ORDER BY created_at DESC LIMIT 100`)
        .all();

      return {
        status: 200,
        body: {
          ok: true,
          serverNow: nowMs,
          entryCode: settings.entry_code,
          liveSessions,
          waitingEntries,
          pendingPayouts: (pendingRes.results || []).map(enrichGradeFields),
          paidPayouts: (paidRes.results || []).map(enrichGradeFields),
          cancelledPayouts: (cancelledRes.results || []).map(enrichGradeFields),
          blockedAttempts: blockedRes.results || [],
        },
      };
    },

    async markPayoutPaid(payoutId) {
      const nowMs = now();
      const payout = await db.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId).first();
      if (!payout) {
        return { status: 404, body: { ok: false, message: '지급 항목을 찾을 수 없어요.' } };
      }
      if (payout.status !== 'PENDING') {
        return { status: 409, body: { ok: false, code: 'ALREADY_PAID', message: '이미 지급 처리되었거나 대기 상태가 아니에요.' } };
      }

      // Record coin count using the grade coin setting active at the exact moment of payout
      const settings = await loadSettings(db);
      const coinsAtPay = Number(settings.grade_coins?.[payout.grade_level] ?? payout.coins ?? 0);

      const upd = await db
        .prepare(`UPDATE payouts SET status = 'PAID', coins = ?, paid_at = ?, updated_at = ? WHERE id = ? AND status = 'PENDING'`)
        .bind(coinsAtPay, nowMs, nowMs, payoutId)
        .run();

      if ((upd.meta?.changes ?? 0) === 0) {
        return { status: 409, body: { ok: false, code: 'ALREADY_PAID', message: '이미 지급 처리되었어요.' } };
      }

      await recordAdminLog(
        db,
        'PAYOUT_PAID',
        payoutId,
        {
          display_name: payout.display_name,
          coins: coinsAtPay,
          grade_level: payout.grade_level,
          grade_tier: getGradeTierName(payout.grade_level),
        },
        nowMs
      );
      const updated = await db.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId).first();
      return { status: 200, body: { ok: true, payout: enrichGradeFields(updated) } };
    },

    async undoPayoutPaid(payoutId) {
      const nowMs = now();
      const payout = await db.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId).first();
      if (!payout) {
        return { status: 404, body: { ok: false, message: '지급 항목을 찾을 수 없어요.' } };
      }
      if (payout.status !== 'PAID') {
        return { status: 400, body: { ok: false, message: '지급 완료 항목만 되돌릴 수 있어요.' } };
      }
      const undoRes = await db
        .prepare(
          `UPDATE payouts SET status = 'PENDING', paid_at = NULL, updated_at = ? WHERE id = ? AND status = 'PAID'`
        )
        .bind(nowMs, payoutId)
        .run();
      if ((undoRes.meta?.changes ?? 0) === 0) {
        return {
          status: 409,
          body: { ok: false, code: 'STATUS_CHANGED', message: '다른 담당자가 먼저 상태를 바꿨어요. 새로고침해 주세요.' },
        };
      }

      await recordAdminLog(db, 'PAYOUT_UNDO', payoutId, { display_name: payout.display_name }, nowMs);
      const updated = await db.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId).first();
      return { status: 200, body: { ok: true, payout: enrichGradeFields(updated) } };
    },

    async cancelPayout(payoutId, reason) {
      const nowMs = now();
      const trimmed = typeof reason === 'string' ? reason.trim() : '';
      if (!trimmed) {
        return { status: 400, body: { ok: false, code: 'REASON_REQUIRED', message: '지급 취소 사유를 반드시 입력해 주세요.' } };
      }
      const payout = await db.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId).first();
      if (!payout) {
        return { status: 404, body: { ok: false, message: '지급 항목을 찾을 수 없어요.' } };
      }
      if (payout.status === 'CANCELLED') {
        return { status: 400, body: { ok: false, message: '이미 취소된 항목이에요.' } };
      }

      // Conditional on the status we just read, so two parallel cancels / cancel+undo can't both win.
      const cancelRes = await db
        .prepare(
          `UPDATE payouts SET status = 'CANCELLED', cancelled_at = ?, cancel_reason = ?, updated_at = ?
           WHERE id = ? AND status = ? AND status != 'CANCELLED'`
        )
        .bind(nowMs, trimmed, nowMs, payoutId, payout.status)
        .run();
      if ((cancelRes.meta?.changes ?? 0) === 0) {
        // Lost a race against another staff action: same 409 family as pay/undo (N-07).
        return {
          status: 409,
          body: {
            ok: false,
            code: 'STATUS_CHANGED',
            message: '이미 취소되었거나 다른 담당자가 상태를 바꿨어요. 새로고침해 주세요.',
          },
        };
      }

      await recordAdminLog(
        db,
        'PAYOUT_CANCEL',
        payoutId,
        { display_name: payout.display_name, reason: trimmed },
        nowMs
      );
      const updated = await db.prepare('SELECT * FROM payouts WHERE id = ?').bind(payoutId).first();
      return { status: 200, body: { ok: true, payout: enrichGradeFields(updated) } };
    },

    // Mark a single blocked/duplicate attempt as checked without granting an extra play.
    async dismissBlockedAttempt(attemptId) {
      const nowMs = now();
      const id = Number(attemptId);
      if (!Number.isInteger(id) || id <= 0) {
        return { status: 400, body: { ok: false, message: '잘못된 기록 번호예요.' } };
      }
      const res = await db
        .prepare(`UPDATE blocked_attempts SET resolved = 1, resolved_at = ? WHERE id = ? AND resolved = 0`)
        .bind(nowMs, id)
        .run();
      if ((res.meta?.changes ?? 0) === 0) {
        return { status: 409, body: { ok: false, message: '이미 확인된 기록이에요.' } };
      }
      await recordAdminLog(db, 'BLOCKED_DISMISS', String(id), {}, nowMs);
      return { status: 200, body: { ok: true } };
    },

    // N-01 / R3-03~05: a guest who really changed phones gets their held WAITING entry released by staff,
    // then can enter again. The alert remembers exactly which entry was held (entry_id), so:
    //  - only THAT entry is ever released, never a later, unrelated entry of the same student id (R3-04)
    //  - an entry that is mid-practice is not released and the alert stays open (409, R3-05)
    //  - an entry that already ended just closes the stale alert (409 ALREADY_GONE)
    async releaseWaitingEntry(attemptId) {
      const nowMs = now();
      const id = Number(attemptId);
      if (!Number.isInteger(id) || id <= 0) {
        return { status: 400, body: { ok: false, message: '잘못된 기록 번호예요.' } };
      }
      const attempt = await db.prepare('SELECT * FROM blocked_attempts WHERE id = ?').bind(id).first();
      if (!attempt || attempt.reason !== 'DUPLICATE_ENTRY') {
        return { status: 400, body: { ok: false, message: '대기 중복 기록에서만 대기 해제를 할 수 있어요.' } };
      }
      if (attempt.resolved) {
        return { status: 409, body: { ok: false, code: 'ALREADY_RESOLVED', message: '이미 처리된 기록이에요.' } };
      }
      const entry = attempt.entry_id
        ? await db.prepare('SELECT id, status, expires_at FROM entries WHERE id = ?').bind(attempt.entry_id).first()
        : null;
      const liveWaiting = entry && entry.status === 'WAITING' && entry.expires_at >= nowMs;
      if (entry && entry.status === 'IN_PRACTICE') {
        return {
          status: 409,
          body: {
            ok: false,
            code: 'NOTHING_TO_RELEASE',
            message: '대기 중인 학생이 지금 연습 중이라 해제할 수 없어요. 연습이 끝난 뒤 다시 눌러 주세요.',
          },
        };
      }
      // Claim the alert first so two staff taps can't both act.
      const claim = await db
        .prepare(`UPDATE blocked_attempts SET resolved = 1, resolved_at = ? WHERE id = ? AND resolved = 0`)
        .bind(nowMs, id)
        .run();
      if ((claim.meta?.changes ?? 0) === 0) {
        return { status: 409, body: { ok: false, code: 'ALREADY_RESOLVED', message: '이미 처리된 기록이에요.' } };
      }
      if (!liveWaiting) {
        // Old alert (pre-0004 rows have no entry_id) or the held entry already ended: nothing to release.
        await recordAdminLog(db, 'RELEASE_WAITING_ENTRY', attempt.student_id, { attempt_id: id, released: 0, gone: true }, nowMs);
        return {
          status: 409,
          body: { ok: false, code: 'ALREADY_GONE', message: '그 대기는 이미 끝났어요. 경고만 닫았어요.' },
        };
      }
      const released = await db
        .prepare(`UPDATE entries SET status = 'EXPIRED', updated_at = ? WHERE id = ? AND status = 'WAITING'`)
        .bind(nowMs, attempt.entry_id)
        .run();
      if ((released.meta?.changes ?? 0) === 0) {
        // The holder started a game between our read and the update: keep the alert open.
        await db.prepare('UPDATE blocked_attempts SET resolved = 0, resolved_at = NULL WHERE id = ?').bind(id).run();
        return {
          status: 409,
          body: {
            ok: false,
            code: 'NOTHING_TO_RELEASE',
            message: '대기 중인 학생이 방금 게임을 시작해서 해제하지 않았어요.',
          },
        };
      }
      await recordAdminLog(
        db,
        'RELEASE_WAITING_ENTRY',
        attempt.student_id,
        { attempt_id: id, entry_id: attempt.entry_id, holder: attempt.holder_display_name, requester: attempt.display_name, released: 1 },
        nowMs
      );
      return { status: 200, body: { ok: true, released: 1 } };
    },

    async allowExtraPlay(studentId) {
      const nowMs = now();
      if (!studentId) {
        return { status: 400, body: { ok: false, message: '학번이 필요합니다.' } };
      }
      await ensureAllowanceRow(db, studentId, nowMs);
      // Grant only while every allowed main play is used up, so a double tap / parallel request
      // can never stack two extra plays (N-02).
      const grant = await db
        .prepare(
          `UPDATE allowances SET extra_plays = extra_plays + 1, updated_at = ?
           WHERE student_id = ? AND main_plays_used >= 1 + extra_plays`
        )
        .bind(nowMs, studentId)
        .run();
      // Only "already played" rows are settled by granting a play. Hijack / duplicate-entry alerts
      // (MAIN_IN_PROGRESS, DUPLICATE_ENTRY) stay open until staff press [확인] on them (N-04).
      await db
        .prepare(
          `UPDATE blocked_attempts SET resolved = 1, resolved_at = ?
           WHERE student_id = ? AND resolved = 0 AND (reason = 'ALREADY_PLAYED' OR reason IS NULL)`
        )
        .bind(nowMs, studentId)
        .run();
      if ((grant.meta?.changes ?? 0) === 0) {
        const current = await db.prepare('SELECT * FROM allowances WHERE student_id = ?').bind(studentId).first();
        if ((current?.main_plays_used || 0) < 1) {
          // R3-07: never played yet, so there is nothing to allow (not "already allowed").
          return {
            status: 409,
            body: {
              ok: false,
              code: 'NOT_NEEDED',
              message: '아직 본게임 기회가 남아 있어요. 허용할 필요가 없어요.',
              allowance: current,
            },
          };
        }
        return {
          status: 409,
          body: {
            ok: false,
            code: 'ALREADY_ALLOWED',
            message: '이미 추가 1회가 허용되어 있어요 (아직 사용 전).',
            allowance: current,
          },
        };
      }

      const updated = await db.prepare('SELECT * FROM allowances WHERE student_id = ?').bind(studentId).first();
      await recordAdminLog(
        db,
        'ALLOW_EXTRA_PLAY',
        studentId,
        { extra_plays: updated.extra_plays, main_plays_used: updated.main_plays_used },
        nowMs
      );
      return { status: 200, body: { ok: true, allowance: updated } };
    },

    async getRecords({ q = '', mode = 'ALL', payoutStatus = 'ALL' } = {}) {
      const conditions = [];
      const params = [];

      if (q && q.trim()) {
        conditions.push('(s.student_id LIKE ? OR s.display_name LIKE ?)');
        const like = `%${q.trim()}%`;
        params.push(like, like);
      }
      if (mode === 'MAIN' || mode === 'PRACTICE') {
        conditions.push('s.mode = ?');
        params.push(mode);
      }
      if (payoutStatus === 'PENDING' || payoutStatus === 'PAID' || payoutStatus === 'CANCELLED') {
        conditions.push('p.status = ?');
        params.push(payoutStatus);
      }

      const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const sessionsRes = await db
        .prepare(
          `SELECT s.id, s.student_id, s.display_name, s.mode, s.status, s.practice_index,
                  s.vault, s.pot, s.max_streak, s.final_score, s.grade_level, s.draw_count, s.tickets,
                  s.started_at, s.ended_at, s.created_at,
                  p.id AS payout_id, p.coins AS payout_coins, p.status AS payout_status,
                  p.paid_at, p.cancel_reason
           FROM sessions s
           LEFT JOIN payouts p ON p.session_id = s.id
           ${whereSql}
           ORDER BY s.created_at DESC
           LIMIT 300`
        )
        .bind(...params)
        .all();

      const logsRes = await db
        .prepare(`SELECT * FROM admin_log ORDER BY created_at DESC LIMIT 100`)
        .all();

      return {
        status: 200,
        body: {
          ok: true,
          sessions: (sessionsRes.results || []).map(enrichGradeFields),
          adminLogs: logsRes.results || [],
        },
      };
    },

    async getSessionDetail(sessionId) {
      const session = await db
        .prepare(
          `SELECT s.*, p.id AS payout_id, p.coins AS payout_coins, p.status AS payout_status,
                  p.paid_at, p.cancelled_at, p.cancel_reason
           FROM sessions s
           LEFT JOIN payouts p ON p.session_id = s.id
           WHERE s.id = ?`
        )
        .bind(sessionId)
        .first();

      if (!session) {
        return { status: 404, body: { ok: false, message: '세션을 찾을 수 없어요.' } };
      }

      const movesRes = await db
        .prepare(`SELECT * FROM moves WHERE session_id = ? ORDER BY id ASC`)
        .bind(sessionId)
        .all();

      // K3: the device-binding hash is a player-side credential; staff never need it, so it never leaves the server.
      const { device_hash: _deviceHash, ...publicSession } = session;
      return {
        status: 200,
        body: {
          ok: true,
          session: {
            ...enrichGradeFields(publicSession),
            state: JSON.parse(session.state_json),
          },
          moves: (movesRes.results || []).map((m) => ({
            ...m,
            details: m.details_json ? JSON.parse(m.details_json) : null,
          })),
        },
      };
    },

    async exportCsv() {
      const csv = await buildRecordsCsv();
      return {
        status: 200,
        csv,
        filename: `ground-highlow-records-${new Date(now()).toISOString().slice(0, 10)}.csv`,
      };
    },

    async getSettings() {
      const settings = await loadSettings(db);
      return {
        status: 200,
        body: {
          ok: true,
          settings,
          gradeBoundaries: GRADE_BOUNDARIES,
        },
      };
    },

    async updateSettings(patch = {}) {
      const nowMs = now();
      const current = await loadSettings(db);
      const next = {
        ...current,
        grade_coins: { ...current.grade_coins },
      };

      if (patch.entry_code !== undefined) {
        const code = normalizeEntryCode(patch.entry_code);
        // Guests type this on a phone keyboard: ASCII letters/digits only, 2~20 chars (no spaces/emoji/symbols).
        if (!/^[A-Za-z0-9]{2,20}$/.test(code)) {
          return {
            status: 400,
            body: {
              ok: false,
              code: 'INVALID_ENTRY_CODE_FORMAT',
              message: '입장 코드는 영문·숫자 2~20자로 입력해 주세요 (공백·기호·이모지 불가). 6자 이상을 권장해요.',
            },
          };
        }
        next.entry_code = code;
      }

      if (patch.entry_expiry_minutes !== undefined) {
        const mins = Number(patch.entry_expiry_minutes);
        if (!Number.isInteger(mins) || mins < 1 || mins > 180) {
          return { status: 400, body: { ok: false, message: '만료 시간은 1~180분 사이 정수여야 해요.' } };
        }
        next.entry_expiry_minutes = mins;
      }

      const rangeKeys = ['grade_min', 'grade_max', 'class_min', 'class_max', 'number_min', 'number_max'];
      for (const k of rangeKeys) {
        if (patch[k] !== undefined) {
          const v = Number(patch[k]);
          if (!Number.isInteger(v) || v < 1 || v > 99) {
            return { status: 400, body: { ok: false, message: `${k} 값이 올바르지 않아요.` } };
          }
          next[k] = v;
        }
      }
      if (next.grade_min > next.grade_max || next.class_min > next.class_max || next.number_min > next.number_max) {
        return { status: 400, body: { ok: false, message: '최소값이 최대값보다 클 수 없어요.' } };
      }

      let coinsChanged = false;
      if (patch.grade_coins && typeof patch.grade_coins === 'object') {
        for (let g = 1; g <= 10; g++) {
          if (patch.grade_coins[g] !== undefined) {
            const c = Number(patch.grade_coins[g]);
            if (!Number.isInteger(c) || c < 0 || c > 1000) {
              return { status: 400, body: { ok: false, message: `${g}등급 코인 수가 올바르지 않아요.` } };
            }
            if (next.grade_coins[g] !== c) coinsChanged = true;
            next.grade_coins[g] = c;
          }
        }
      }

      for (const [k, v] of Object.entries(next)) {
        await saveSetting(db, k, v, nowMs);
      }

      if (coinsChanged) {
        for (let g = 1; g <= 10; g++) {
          await db
            .prepare(`UPDATE payouts SET coins = ?, updated_at = ? WHERE status = 'PENDING' AND grade_level = ?`)
            .bind(next.grade_coins[g], nowMs, g)
            .run();
        }
      }

      await recordAdminLog(db, 'SETTINGS_UPDATE', null, next, nowMs);
      return {
        status: 200,
        body: { ok: true, settings: next, gradeBoundaries: GRADE_BOUNDARIES },
      };
    },

    async resetAllData(password) {
      const nowMs = now();
      if (!env.ADMIN_PASSWORD || !timingSafeEqualStr(password, env.ADMIN_PASSWORD)) {
        return {
          status: 401,
          body: { ok: false, code: 'INVALID_PASSWORD', message: '관리자 비밀번호가 일치하지 않아요.' },
        };
      }

      // Generate backup CSV before clearing
      const backupCsv = await buildRecordsCsv();
      const filename = `ground-highlow-backup-${new Date(nowMs).toISOString().replace(/[:.]/g, '-')}.csv`;

      await db.prepare('DELETE FROM moves').run();
      await db.prepare('DELETE FROM payouts').run();
      await db.prepare('DELETE FROM sessions').run();
      await db.prepare('DELETE FROM entries').run();
      await db.prepare('DELETE FROM allowances').run();
      await db.prepare('DELETE FROM blocked_attempts').run();

      await recordAdminLog(db, 'DATA_RESET', null, { backupFilename: filename }, nowMs);

      return {
        status: 200,
        body: {
          ok: true,
          message: '모든 운영 데이터가 초기화되었어요 (CSV 백업 포함).',
          backupCsv,
          filename,
        },
      };
    },
  };
}
