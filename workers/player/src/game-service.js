import { GAME_CONFIG, GRADE_BOUNDARIES, ITEMS, ITEM_ORDER, JOKER_CONFIG } from '../../../shared/config.js';
import {
  SUITS,
  MIN_RANK,
  MAX_RANK,
  applyFailVaultCut,
  calculateGrade,
  calculateWinGain,
  confirmCodeOf,
  cryptoRandomFloat,
  cryptoRandomInt,
  difficultyFactor,
  drawUniformCard,
  evaluatePrediction,
  formatGradeLabel,
  generateId,
  getCardBand,
  getGradeTierName,
  isChoiceAllowed,
  validateStudentInput,
  verifyEntryCode,
} from '../../../shared/rules.js';
import { ensureAllowanceRow, loadSettings } from '../../../shared/db-helpers.js';

// ---- Device binding (R3-01 / Q-05) ----
// createEntry issues a random device token to the phone; only its SHA-256 is stored (entries/sessions.device_hash).
// Knowing a classmate's student id + name is NOT enough: a live entry is re-used, and a running game resumed,
// only by the phone holding that token (or, for a waiting entry, the phone holding its own secret entry id).
const DEVICE_TOKEN_RE = /^[a-f0-9]{32}$/;
const IN_USE_MESSAGE = '이 학번은 다른 기기에서 이미 입장했어요. 본인이 맞다면 담당자에게 문의하세요';
const ELSEWHERE_MESSAGE = '이 게임은 처음 시작한 기기에서만 이어서 할 수 있어요. 담당자에게 문의하세요';

function cleanDeviceToken(token) {
  return typeof token === 'string' && DEVICE_TOKEN_RE.test(token) ? token : null;
}

function newDeviceToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function hashDeviceToken(token) {
  const clean = cleanDeviceToken(token);
  if (!clean) return null;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`ghl-device:${clean}`));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createInitialSessionState(nowMs, mode) {
  return {
    clock: {
      remainingMs: GAME_CONFIG.mainDurationMs,
      freezeMs: 0,
      lastTickAt: nowMs,
      inStore: false,
      cutscenePaused: false,
      cutsceneMaxUntil: 0,
      zeroedByPenalty: false,
    },
    normalDrawCount: 0,     // counts normal (2..A) prediction draws only; Joker draws excluded
    inventory: [],          // array of item IDs (max 3)
    purchaseCounts: {},     // { [itemId]: count }
    itemUsedThisDraw: false,
    blackDicePending: 0,    // 0 or 1..6
    diceLockWinsNeeded: 0,  // 0, 1, or 2
    goldChipActive: false,
    rustyCoin: null,        // null or { face: 'HEADS'|'TAILS', remainingMs }
    phoneCommitments: {},   // server-secret: { [targetNormalDraw]: { rank, suit, band } }
    phoneHints: [],         // client-visible: [{ targetNormalDraw, band, fulfilled }]
    jokerProb: 0,           // pre-trigger accumulated probability (0..0.20)
    jokerTriggers: 0,       // number of times Joker has triggered in this game
    itemsDisabled: mode !== 'MAIN',
    lastEvent: null,
  };
}

export function getEffectiveJokerProb(mode, vault, state) {
  if (mode !== 'MAIN') return 0;
  if ((vault || 0) < JOKER_CONFIG.minVaultToArm) return 0;
  if ((state.jokerTriggers || 0) >= 1) return JOKER_CONFIG.postTriggerProb;
  return Math.min(JOKER_CONFIG.maxProb, state.jokerProb || 0);
}

export function advanceClock(state, nowMs) {
  const clock = state.clock;
  if (!clock) return;
  const dtTotal = Math.max(0, nowMs - clock.lastTickAt);
  if (dtTotal === 0) return;

  let dtActive = 0;

  if (clock.cutscenePaused) {
    if (nowMs <= clock.cutsceneMaxUntil) {
      // Entire interval paused for item or joker cutscene
      clock.lastTickAt = nowMs;
      return;
    }
    // Cutscene safety cap exceeded; elapsed time after cap counts normally
    dtActive = Math.max(0, nowMs - clock.cutsceneMaxUntil);
    clock.cutscenePaused = false;
    clock.cutsceneMaxUntil = 0;
  } else {
    dtActive = dtTotal;
  }

  let dtForClock = dtActive;

  // Rusty coin 5s buff runs during non-cutscene active play
  if (state.rustyCoin && state.rustyCoin.remainingMs > 0) {
    state.rustyCoin.remainingMs = Math.max(0, state.rustyCoin.remainingMs - dtActive);
    if (state.rustyCoin.remainingMs <= 0) {
      state.rustyCoin = null;
    }
  }

  // If frozen by Ice (5s) or Dynamite Dud (7s), stay completely frozen even inside STORE!
  if (clock.freezeMs > 0 && dtForClock > 0) {
    const usedFreeze = Math.min(clock.freezeMs, dtForClock);
    clock.freezeMs -= usedFreeze;
    dtForClock -= usedFreeze;
  }

  if (dtForClock > 0) {
    const rate = clock.inStore ? GAME_CONFIG.storeTimerRate : 1.0;
    clock.remainingMs -= dtForClock * rate;
  }

  clock.lastTickAt = nowMs;
}

export function serializeSessionForClient(sessionRow, state, nowMs) {
  const effectiveState = JSON.parse(JSON.stringify(state));
  if (sessionRow.status === 'ACTIVE') {
    advanceClock(effectiveState, nowMs);
  }

  const currentRank = sessionRow.current_rank;
  const streak = sessionRow.streak;
  const steps = effectiveState.blackDicePending > 0 ? effectiveState.blackDicePending : 1;
  const doubleGain = Boolean(effectiveState.goldChipActive);

  const highAllowed = isChoiceAllowed(currentRank, 'HIGH');
  const lowAllowed = isChoiceAllowed(currentRank, 'LOW');

  const highPreview = highAllowed
    ? {
        allowed: true,
        difficulty: difficultyFactor(currentRank, 'HIGH'),
        gain: calculateWinGain(currentRank, 'HIGH', streak, steps, doubleGain),
      }
    : { allowed: false, difficulty: 0, gain: 0 };

  const lowPreview = lowAllowed
    ? {
        allowed: true,
        difficulty: difficultyFactor(currentRank, 'LOW'),
        gain: calculateWinGain(currentRank, 'LOW', streak, steps, doubleGain),
      }
    : { allowed: false, difficulty: 0, gain: 0 };

  const storeItems = ITEM_ORDER.map((id) => {
    const item = ITEMS[id];
    const bought = effectiveState.purchaseCounts[id] || 0;
    const remainingStock = Math.max(0, item.maxPerGame - bought);
    return {
      id: item.id,
      name: item.name,
      price: item.price,
      maxPerGame: item.maxPerGame,
      bought,
      remainingStock,
      soldOut: remainingStock === 0,
      summary: item.summary,
      penalty: item.penalty,
    };
  });

  const normalDrawCount = Number.isInteger(effectiveState.normalDrawCount)
    ? effectiveState.normalDrawCount
    : sessionRow.draw_count;

  // Strictly NEVER expose committed card ranks/suits from phoneCommitments!
  const activePhoneHints = (effectiveState.phoneHints || [])
    .filter((h) => {
      const target = h.targetNormalDraw ?? h.targetDraw;
      return !h.fulfilled && target > normalDrawCount;
    })
    .map((h) => {
      const target = h.targetNormalDraw ?? h.targetDraw;
      return {
        drawsAhead: target - normalDrawCount,
        band: h.band,
        label: h.band === 'HIGH_BAND' ? '높은 구간 (9~A)' : '낮은 구간 (2~8)',
      };
    })
    .sort((a, b) => a.drawsAhead - b.drawsAhead);

  const remainingMs = Math.max(0, Math.round(effectiveState.clock.remainingMs));
  const displayedJokerProb = getEffectiveJokerProb(sessionRow.mode, sessionRow.vault, effectiveState);

  return {
    id: sessionRow.id,
    entryId: sessionRow.entry_id,
    studentId: sessionRow.student_id,
    displayName: sessionRow.display_name,
    mode: sessionRow.mode,
    status: sessionRow.status,
    practiceIndex: sessionRow.practice_index,
    maxPractice: GAME_CONFIG.maxPracticePlays,
    startedAt: sessionRow.started_at,
    endedAt: sessionRow.ended_at,
    vault: sessionRow.vault,
    pot: sessionRow.pot,
    basePot: GAME_CONFIG.basePot,
    streak: sessionRow.streak,
    maxStreak: sessionRow.max_streak,
    finalScore: sessionRow.final_score,
    gradeLevel: sessionRow.grade_level,
    gradeTier: getGradeTierName(sessionRow.grade_level),
    gradeLabel: formatGradeLabel(sessionRow.grade_level),
    currentCard: {
      rank: sessionRow.current_rank,
      suit: sessionRow.current_suit,
    },
    drawCount: sessionRow.draw_count,
    normalDrawCount,
    tickets: sessionRow.tickets,
    lastSeq: sessionRow.last_seq,
    serverNow: nowMs,
    confirmCode: sessionRow.mode === 'MAIN' ? confirmCodeOf(sessionRow.id) : null,
    timer: {
      remainingMs,
      rawRemainingMs: Math.round(effectiveState.clock.remainingMs),
      freezeMs: Math.max(0, Math.round(effectiveState.clock.freezeMs)),
      inStore: Boolean(effectiveState.clock.inStore),
      cutscenePaused: Boolean(effectiveState.clock.cutscenePaused),
      rate: effectiveState.clock.cutscenePaused
        ? 0
        : effectiveState.clock.freezeMs > 0
          ? 0
          : effectiveState.clock.inStore
            ? GAME_CONFIG.storeTimerRate
            : 1.0,
    },
    previews: {
      HIGH: highPreview,
      LOW: lowPreview,
    },
    canCashOut:
      sessionRow.status === 'ACTIVE' &&
      sessionRow.pot > GAME_CONFIG.basePot &&
      effectiveState.diceLockWinsNeeded === 0,
    itemsDisabled: sessionRow.mode !== 'MAIN',
    inventory: effectiveState.inventory,
    maxInventorySlots: GAME_CONFIG.maxInventorySlots,
    itemUsedThisDraw: Boolean(effectiveState.itemUsedThisDraw),
    effects: {
      blackDicePending: effectiveState.blackDicePending,
      diceLockWinsNeeded: effectiveState.diceLockWinsNeeded,
      goldChipActive: Boolean(effectiveState.goldChipActive),
      rustyCoin: effectiveState.rustyCoin
        ? {
            face: effectiveState.rustyCoin.face,
            remainingMs: Math.max(0, Math.round(effectiveState.rustyCoin.remainingMs)),
          }
        : null,
      phoneHints: activePhoneHints,
      jokerProbPercent: Math.round(displayedJokerProb * 100),
      jokerArmed: sessionRow.mode === 'MAIN' && sessionRow.vault >= JOKER_CONFIG.minVaultToArm,
      jokerTriggers: effectiveState.jokerTriggers || 0,
    },
    storeItems,
    lastEvent: effectiveState.lastEvent,
  };
}

export function createGameService(db, deps = {}) {
  const now = () => (typeof deps.now === 'function' ? deps.now() : Date.now());
  const cardRng = deps.rng || null;
  const itemRng = deps.itemRng || deps.rng || null;
  const jokerRng = deps.jokerRng || deps.rng || null;

  async function logMove(sessionId, seq, payload, nowMs) {
    await db
      .prepare(
        `INSERT OR IGNORE INTO moves (
          session_id, seq, move_type, choice, prev_rank, prev_suit, next_rank, next_suit,
          outcome, pot_before, pot_after, vault_before, vault_after, streak_before, streak_after,
          tickets_delta, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        sessionId,
        seq,
        payload.moveType,
        payload.choice ?? null,
        payload.prevRank ?? null,
        payload.prevSuit ?? null,
        payload.nextRank ?? null,
        payload.nextSuit ?? null,
        payload.outcome ?? null,
        payload.potBefore ?? null,
        payload.potAfter ?? null,
        payload.vaultBefore ?? null,
        payload.vaultAfter ?? null,
        payload.streakBefore ?? null,
        payload.streakAfter ?? null,
        payload.ticketsDelta ?? 0,
        payload.details ? JSON.stringify(payload.details) : null,
        nowMs
      )
      .run();
  }

  // Optimistic-concurrency (CAS) helpers.
  // Every row loaded for mutation remembers the last_seq it was read with (`__casSeq`).
  // Writes only succeed when last_seq is unchanged AND the session is not FINISHED.
  function casSeqOf(row) {
    return Number.isInteger(row.__casSeq) ? row.__casSeq : row.last_seq;
  }

  async function readSessionRow(sessionId) {
    const row = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sessionId).first();
    if (row) row.__casSeq = row.last_seq;
    return row;
  }

  async function finalizeSession(sessionRow, state, nowMs, reason = 'TIMEOUT') {
    if (sessionRow.status === 'FINISHED') {
      return { session: sessionRow, state };
    }
    const expectedSeq = casSeqOf(sessionRow);
    // Finalizing bumps last_seq so any racing action that loaded the old row fails its CAS.
    const finalSeq = Math.max(Number(sessionRow.last_seq) || 0, expectedSeq + 1);

    // Important: even if diceLockWinsNeeded > 0 or goldChipActive, timeout NEVER deducts from vault!
    const finalScore = sessionRow.vault; // Unbanked pot disappears on timeout
    const gradeLevel = calculateGrade(finalScore);
    state.clock.remainingMs = 0;
    state.clock.inStore = false;
    state.clock.cutscenePaused = false;
    state.clock.cutsceneMaxUntil = 0;
    state.lastEvent = {
      type: 'FINISHED',
      reason,
      finalScore,
      gradeLevel,
      gradeTier: getGradeTierName(gradeLevel),
      at: nowMs,
    };

    const updateRes = await db
      .prepare(
        `UPDATE sessions
         SET status = 'FINISHED', ended_at = ?, pot = ?, streak = 0,
             final_score = ?, grade_level = ?, last_seq = ?, state_json = ?, updated_at = ?
         WHERE id = ? AND status != 'FINISHED' AND last_seq = ?`
      )
      .bind(
        nowMs,
        GAME_CONFIG.basePot,
        finalScore,
        gradeLevel,
        finalSeq,
        JSON.stringify(state),
        nowMs,
        sessionRow.id,
        expectedSeq
      )
      .run();

    if ((updateRes.meta?.changes ?? 0) > 0) {
      await logMove(
        sessionRow.id,
        finalSeq,
        {
          moveType: 'TIMEOUT',
          outcome: reason,
          potBefore: sessionRow.pot,
          potAfter: GAME_CONFIG.basePot,
          vaultBefore: sessionRow.vault,
          vaultAfter: finalScore,
          streakBefore: sessionRow.streak,
          streakAfter: 0,
          details: { reason, finalScore, gradeLevel, gradeTier: getGradeTierName(gradeLevel) },
        },
        nowMs
      );

      if (sessionRow.mode === 'MAIN') {
        const settings = await loadSettings(db);
        const coins = Number(settings.grade_coins?.[gradeLevel] ?? 0);
        await db
          .prepare(
            `INSERT OR IGNORE INTO payouts (
              id, session_id, student_id, display_name, final_score, grade_level, coins, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`
          )
          .bind(
            generateId('pay'),
            sessionRow.id,
            sessionRow.student_id,
            sessionRow.display_name,
            finalScore,
            gradeLevel,
            coins,
            nowMs,
            nowMs
          )
          .run();

        await db
          .prepare(`UPDATE entries SET status = 'COMPLETED', updated_at = ? WHERE id = ?`)
          .bind(nowMs, sessionRow.entry_id)
          .run();
      } else {
        // Practice ended: return entry to WAITING if not expired
        await db
          .prepare(
            `UPDATE entries
             SET status = CASE WHEN EXISTS (
                   SELECT 1 FROM entries e2
                   WHERE e2.student_id = entries.student_id AND e2.status = 'WAITING' AND e2.id != entries.id
                 ) THEN 'EXPIRED' ELSE 'WAITING' END,
                 active_session_id = NULL, updated_at = ?
             WHERE id = ? AND status = 'IN_PRACTICE'`
          )
          .bind(nowMs, sessionRow.entry_id)
          .run();
      }
    }

    const fresh = await readSessionRow(sessionRow.id);
    const freshState = JSON.parse(fresh.state_json);
    if ((updateRes.meta?.changes ?? 0) === 0 && fresh.status !== 'FINISHED') {
      // A concurrent action committed first (last_seq moved). Caller must reload and retry.
      return { session: fresh, state: freshState, conflict: true };
    }
    return { session: fresh, state: freshState };
  }

  async function loadSessionAndAdvance(sessionId, nowMs, opts = {}) {
    // Retry when a timeout-finalize loses its CAS against a concurrent action (re-read fresh state).
    for (let attempt = 0; attempt < 4; attempt++) {
      const loaded = await loadSessionAndAdvanceOnce(sessionId, nowMs, opts);
      if (!loaded || !loaded.conflict) return loaded;
    }
    const row = await readSessionRow(sessionId);
    return row ? { session: row, state: JSON.parse(row.state_json), timedOut: row.status === 'FINISHED' } : null;
  }

  async function loadSessionAndAdvanceOnce(sessionId, nowMs, { checkTimeout = true, useGrace = false } = {}) {
    const row = await readSessionRow(sessionId);
    if (!row) return null;
    const state = JSON.parse(row.state_json);
    if (!Number.isInteger(state.normalDrawCount)) {
      state.normalDrawCount = row.draw_count;
    }

    // Auto-activate READY session if client stalled past readyMaxWaitMs
    if (row.status === 'READY' && nowMs - row.created_at > GAME_CONFIG.readyMaxWaitMs) {
      const startAt = row.created_at + GAME_CONFIG.readyIntroMs;
      state.clock.lastTickAt = startAt;
      await db
        .prepare(
          `UPDATE sessions SET status = 'ACTIVE', started_at = ?, state_json = ?, updated_at = ? WHERE id = ? AND status = 'READY'`
        )
        .bind(startAt, JSON.stringify(state), nowMs, row.id)
        .run();
      row.status = 'ACTIVE';
      row.started_at = startAt;
    }

    if (row.status === 'ACTIVE') {
      advanceClock(state, nowMs);
      // Never grant +0.5s grace if dynamite explosion explicitly blew timer to 0!
      const allowGrace = useGrace && !state.clock.zeroedByPenalty;
      const threshold = allowGrace ? -GAME_CONFIG.networkGraceMs : 0;
      if (checkTimeout && !state.clock.cutscenePaused && state.clock.remainingMs <= threshold) {
        const reason = state.clock.zeroedByPenalty ? 'DYNAMITE_TIMEOUT' : 'TIMEOUT';
        const finalized = await finalizeSession(row, state, nowMs, reason);
        if (finalized.conflict) return { ...finalized, timedOut: false };
        return { ...finalized, timedOut: true };
      }
    }

    return { session: row, state, timedOut: false };
  }

  // CAS save: succeeds only if nobody else committed since this row was loaded and the
  // session is still open. Returns false on conflict; callers must NOT log the move then.
  async function saveSession(session, state, nowMs) {
    const expectedSeq = casSeqOf(session);
    const res = await db
      .prepare(
        `UPDATE sessions
         SET vault = ?, pot = ?, streak = ?, max_streak = ?,
             current_rank = ?, current_suit = ?, draw_count = ?, tickets = ?,
             last_seq = ?, state_json = ?, updated_at = ?
         WHERE id = ? AND last_seq = ? AND status != 'FINISHED'`
      )
      .bind(
        session.vault,
        session.pot,
        session.streak,
        session.max_streak,
        session.current_rank,
        session.current_suit,
        session.draw_count,
        session.tickets,
        session.last_seq,
        JSON.stringify(state),
        nowMs,
        session.id,
        expectedSeq
      )
      .run();
    if ((res.meta?.changes ?? 0) === 0) return false;
    session.__casSeq = session.last_seq;
    return true;
  }

  // Lost a CAS race: re-read and answer as dedupe (same/older seq), finished, or 409 CONFLICT.
  async function conflictResponse(sessionId, seq, nowMs) {
    const fresh = await readSessionRow(sessionId);
    if (!fresh) {
      return { status: 404, body: { ok: false, code: 'SESSION_NOT_FOUND', message: '세션을 찾을 수 없어요.' } };
    }
    const session = serializeSessionForClient(fresh, JSON.parse(fresh.state_json), nowMs);
    if (fresh.status === 'FINISHED') {
      return { status: 200, body: { ok: true, timedOut: true, session } };
    }
    if (seq <= fresh.last_seq) {
      return { status: 200, body: { ok: true, deduped: true, timedOut: false, session } };
    }
    return {
      status: 409,
      body: {
        ok: false,
        code: 'CONFLICT',
        message: '다른 요청이 먼저 처리됐어요. 화면을 새로 맞췄으니 다시 눌러 주세요.',
        session,
      },
    };
  }

  async function finalizeFromAction(session, state, nowMs, reason, seq) {
    const finalized = await finalizeSession(session, state, nowMs, reason);
    if (finalized.conflict) return conflictResponse(session.id, seq, nowMs);
    return {
      status: 200,
      body: {
        ok: true,
        timedOut: true,
        session: serializeSessionForClient(finalized.session, finalized.state, nowMs),
      },
    };
  }

  function entryPayload(entry, allowance, allowedPlays) {
    const practiceUsed = allowance.practice_plays_used || 0;
    return {
      id: entry.id,
      studentId: entry.student_id,
      displayName: entry.display_name,
      grade: entry.grade,
      classNo: entry.class_no,
      studentNo: entry.student_no,
      name: entry.name,
      status: entry.status,
      expiresAt: entry.expires_at,
      practiceUsed,
      practiceRemaining: Math.max(0, GAME_CONFIG.maxPracticePlays - practiceUsed),
      maxPractice: GAME_CONFIG.maxPracticePlays,
      allowedMainPlays: allowedPlays,
      mainPlaysUsed: allowance.main_plays_used || 0,
    };
  }

  // The student's live entry (WAITING or IN_PRACTICE, not past its expiry), after settling stale state:
  // time-expired WAITING rows become EXPIRED, and a timed-out practice is finalized first.
  async function findLiveEntry(studentId, nowMs) {
    await db
      .prepare(`UPDATE entries SET status = 'EXPIRED', updated_at = ? WHERE student_id = ? AND status = 'WAITING' AND expires_at < ?`)
      .bind(nowMs, studentId, nowMs)
      .run();
    const practicing = await db
      .prepare(`SELECT active_session_id FROM entries WHERE student_id = ? AND status = 'IN_PRACTICE' AND active_session_id IS NOT NULL`)
      .bind(studentId)
      .all();
    for (const r of practicing.results || []) {
      await loadSessionAndAdvance(r.active_session_id, nowMs);
    }
    return db
      .prepare(
        `SELECT * FROM entries
         WHERE student_id = ? AND (status = 'WAITING' OR status = 'IN_PRACTICE') AND expires_at >= ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .bind(studentId, nowMs)
      .first();
  }

  // Same device = the phone that created this entry: it presents the device token issued with it, or its own
  // secret entry id (never sent to anyone else). The same student id + name from ANOTHER phone is refused
  // (R3-01): names are not secret at a school booth. Staff can release the held entry from the admin page.
  async function reuseOrRefuseEntry(existing, { input, deviceHash, deviceToken, displayName, allowance, allowedPlays, nowMs }) {
    const byToken = Boolean(deviceHash && existing.device_hash && deviceHash === existing.device_hash);
    const byEntryId = typeof input?.currentEntryId === 'string' && input.currentEntryId === existing.id;
    if (byToken || byEntryId) {
      // R3-06: the same phone re-submitting the form mid-practice goes back to that practice game,
      // not to a waiting room whose buttons would all fail with ENTRY_NOT_WAITING.
      if (existing.status === 'IN_PRACTICE' && existing.active_session_id) {
        const loaded = await loadSessionAndAdvance(existing.active_session_id, nowMs);
        if (loaded && loaded.session.status !== 'FINISHED') {
          return {
            status: 200,
            body: {
              ok: true,
              state: 'GAME',
              reused: true,
              entryId: existing.id,
              session: serializeSessionForClient(loaded.session, loaded.state, nowMs),
              ...(byToken ? { deviceToken } : {}),
            },
          };
        }
        existing = (await db.prepare('SELECT * FROM entries WHERE id = ?').bind(existing.id).first()) || existing;
      }
      return {
        status: 200,
        body: {
          ok: true,
          state: 'WAITING',
          reused: true,
          entry: entryPayload(existing, allowance, allowedPlays),
          ...(byToken ? { deviceToken } : {}),
        },
      };
    }
    // Remember WHICH entry is held and by whom (R3-03 / R3-04); the reply itself leaks none of it.
    await db
      .prepare(
        `INSERT INTO blocked_attempts
           (student_id, display_name, reason, resolved, created_at, entry_id, holder_display_name, holder_created_at)
         VALUES (?, ?, 'DUPLICATE_ENTRY', 0, ?, ?, ?, ?)`
      )
      .bind(existing.student_id, displayName, nowMs, existing.id, existing.display_name, existing.created_at)
      .run();
    return {
      status: 409,
      body: { ok: false, code: 'ENTRY_IN_USE', message: IN_USE_MESSAGE },
    };
  }

  return {
    async getPublicConfig() {
      const settings = await loadSettings(db);
      // Note: NEVER expose settings.entry_code here so unpaid outsiders cannot read it from DevTools!
      return {
        ok: true,
        config: {
          title: GAME_CONFIG.title,
          booth: GAME_CONFIG.booth,
          club: GAME_CONFIG.club,
          basePot: GAME_CONFIG.basePot,
          mainDurationMs: GAME_CONFIG.mainDurationMs,
          maxPracticePlays: GAME_CONFIG.maxPracticePlays,
          maxInventorySlots: GAME_CONFIG.maxInventorySlots,
          entryCodeRequired: true,
          entryExpiryMinutes: settings.entry_expiry_minutes,
          ranges: {
            grade_min: settings.grade_min,
            grade_max: settings.grade_max,
            class_min: settings.class_min,
            class_max: settings.class_max,
            number_min: settings.number_min,
            number_max: settings.number_max,
          },
          gradeBoundaries: GRADE_BOUNDARIES,
          items: ITEM_ORDER.map((id) => ({
            id: ITEMS[id].id,
            name: ITEMS[id].name,
            price: ITEMS[id].price,
            maxPerGame: ITEMS[id].maxPerGame,
            summary: ITEMS[id].summary,
            penalty: ITEMS[id].penalty,
          })),
        },
      };
    },

    async createEntry(input) {
      const nowMs = now();
      const settings = await loadSettings(db);

      // 1. Validate booth entry fixed code FIRST so unpaid outsiders cannot probe or pollute student records
      const codeCheck = verifyEntryCode(input?.entryCode, settings.entry_code);
      if (!codeCheck.ok) {
        const status = codeCheck.code === 'ENTRY_CODE_REQUIRED' ? 400 : 403;
        return { status, body: { ok: false, code: codeCheck.code, message: codeCheck.error } };
      }

      // 2. Validate student grade/class/number/name
      const validation = validateStudentInput(input || {}, settings);
      if (!validation.ok) {
        return { status: 400, body: { ok: false, code: 'INVALID_INPUT', message: validation.error } };
      }

      const { grade, classNo, studentNo, name, studentId, displayName } = validation;
      const allowance = await ensureAllowanceRow(db, studentId, nowMs);
      const presentedToken = cleanDeviceToken(input?.deviceToken);
      const presentedHash = await hashDeviceToken(presentedToken);

      // A live MAIN game for this student id must NEVER be handed to another device by re-typing the id.
      // The original device resumes via its own localStorage sessionId + /api/resume.
      const activeMain = await db
        .prepare(
          `SELECT id FROM sessions WHERE student_id = ? AND mode = 'MAIN' AND status != 'FINISHED' ORDER BY created_at DESC LIMIT 1`
        )
        .bind(studentId)
        .first();
      if (activeMain) {
        // Advance the clock first: a stalled game that already ran out is finalized (then normal rules apply).
        const loaded = await loadSessionAndAdvance(activeMain.id, nowMs);
        if (loaded && loaded.session.status !== 'FINISHED' && loaded.session.device_hash && loaded.session.device_hash === presentedHash) {
          // The phone that started this MAIN re-submitted the form: back to its own game, nothing new.
          return {
            status: 200,
            body: {
              ok: true,
              state: 'GAME',
              reused: true,
              entryId: loaded.session.entry_id,
              session: serializeSessionForClient(loaded.session, loaded.state, nowMs),
              deviceToken: presentedToken,
            },
          };
        }
        if (loaded && loaded.session.status !== 'FINISHED') {
          await db
            .prepare(
              `INSERT INTO blocked_attempts (student_id, display_name, reason, resolved, created_at)
               VALUES (?, ?, 'MAIN_IN_PROGRESS', 0, ?)`
            )
            .bind(studentId, displayName, nowMs)
            .run();
          return {
            status: 409,
            body: {
              ok: false,
              code: 'MAIN_IN_PROGRESS',
              message: '이미 본게임이 진행 중이에요. 담당자에게 문의하세요',
            },
          };
        }
      }

      const allowedPlays = 1 + (allowance.extra_plays || 0);
      if ((allowance.main_plays_used || 0) >= allowedPlays) {
        await db
          .prepare(
            `INSERT INTO blocked_attempts (student_id, display_name, reason, resolved, created_at)
             VALUES (?, ?, 'ALREADY_PLAYED', 0, ?)`
          )
          .bind(studentId, displayName, nowMs)
          .run();

        return {
          status: 403,
          body: {
            ok: false,
            code: 'ALREADY_PLAYED',
            message: '이미 플레이했어요. 담당자에게 문의하세요',
            studentId,
            displayName,
          },
        };
      }

      // One live entry per student id (N-01 / N-03 / R3-01).
      // A still-valid WAITING (or IN_PRACTICE) entry is NEVER expired or handed over by someone re-typing the id:
      //  - the same phone (device token or its own entry id) -> the SAME entry back
      //  - any other phone, even with the same name -> 409 ENTRY_IN_USE, recorded for staff ([대기 해제])
      const reuseCtx = { input, deviceHash: presentedHash, deviceToken: presentedToken, displayName, allowance, allowedPlays, nowMs };
      const existing = await findLiveEntry(studentId, nowMs);
      if (existing) {
        return reuseOrRefuseEntry(existing, reuseCtx);
      }
      // A phone that already holds a token keeps it; a new phone gets a fresh server-issued one.
      const deviceToken = presentedToken || newDeviceToken();
      const deviceHash = presentedHash || (await hashDeviceToken(deviceToken));

      const expiryMinutes = Math.max(1, Number(settings.entry_expiry_minutes) || 30);
      const expiresAt = nowMs + expiryMinutes * 60 * 1000;
      const entryId = generateId('ent');

      try {
        await db
          .prepare(
            `INSERT INTO entries (
              id, student_id, grade, class_no, student_no, name, display_name,
              status, active_session_id, created_at, expires_at, updated_at, device_hash
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'WAITING', NULL, ?, ?, ?, ?)`
          )
          .bind(entryId, studentId, grade, classNo, studentNo, name, displayName, nowMs, expiresAt, nowMs, deviceHash)
          .run();
      } catch (err) {
        // Lost a race against a parallel entry for the same id (partial UNIQUE index, migration 0003).
        const winner = await findLiveEntry(studentId, nowMs);
        if (winner) {
          return reuseOrRefuseEntry(winner, reuseCtx);
        }
        throw err;
      }

      const row = await db.prepare('SELECT * FROM entries WHERE id = ?').bind(entryId).first();
      return {
        status: 200,
        body: { ok: true, state: 'WAITING', entry: entryPayload(row, allowance, allowedPlays), deviceToken },
      };
    },

    async resume({ entryId, sessionId, deviceToken } = {}) {
      const nowMs = now();
      const presentedHash = await hashDeviceToken(deviceToken);
      // Q-05: an in-progress game goes back ONLY to the phone that started it.
      const elsewhere = () => ({
        status: 200,
        body: { ok: true, state: 'IN_PROGRESS_ELSEWHERE', message: ELSEWHERE_MESSAGE },
      });

      if (sessionId) {
        const loaded = await loadSessionAndAdvance(sessionId, nowMs);
        if (loaded) {
          // A device-bound running game needs the matching device token, even with its session id.
          if (loaded.session.status !== 'FINISHED' && loaded.session.device_hash && loaded.session.device_hash !== presentedHash) {
            return elsewhere();
          }
          const serialized = serializeSessionForClient(loaded.session, loaded.state, nowMs);
          if (loaded.session.status === 'FINISHED') {
            if (loaded.session.mode === 'MAIN') {
              return { status: 200, body: { ok: true, state: 'MAIN_RESULT', session: serialized } };
            }
            // Practice finished: return practice result alongside refreshed entry info
            const entry = await db.prepare('SELECT * FROM entries WHERE id = ?').bind(loaded.session.entry_id).first();
            const allowance = await ensureAllowanceRow(db, loaded.session.student_id, nowMs);
            return {
              status: 200,
              body: {
                ok: true,
                state: 'PRACTICE_RESULT',
                session: serialized,
                entry: entry
                  ? {
                      id: entry.id,
                      studentId: entry.student_id,
                      displayName: entry.display_name,
                      status: entry.status,
                      expiresAt: entry.expires_at,
                      practiceUsed: allowance.practice_plays_used,
                      practiceRemaining: Math.max(
                        0,
                        GAME_CONFIG.maxPracticePlays - allowance.practice_plays_used
                      ),
                      maxPractice: GAME_CONFIG.maxPracticePlays,
                    }
                  : null,
              },
            };
          }
          return {
            status: 200,
            body: { ok: true, state: 'GAME', session: serialized, entryId: loaded.session.entry_id },
          };
        }
      }

      if (entryId) {
        const entry = await db.prepare('SELECT * FROM entries WHERE id = ?').bind(entryId).first();
        if (!entry) {
          return { status: 200, body: { ok: true, state: 'FIRST' } };
        }

        if (entry.active_session_id) {
          const loaded = await loadSessionAndAdvance(entry.active_session_id, nowMs);
          if (loaded) {
            const serialized = serializeSessionForClient(loaded.session, loaded.state, nowMs);
            if (loaded.session.status === 'FINISHED') {
              if (loaded.session.mode === 'MAIN') {
                return { status: 200, body: { ok: true, state: 'MAIN_RESULT', session: serialized } };
              }
            } else if (!(loaded.session.device_hash && loaded.session.device_hash === presentedHash)) {
              // An entry id alone never hands over a running game (R3-01): the starting phone resumes with its
              // own session id + device token; anyone else gets no session data at all.
              return elsewhere();
            } else {
              return {
                status: 200,
                body: { ok: true, state: 'GAME', session: serialized, entryId: entry.id },
              };
            }
          }
        }

        if (entry.status === 'COMPLETED') {
          const mainSess = await db
            .prepare(
              `SELECT * FROM sessions WHERE entry_id = ? AND mode = 'MAIN' ORDER BY created_at DESC LIMIT 1`
            )
            .bind(entry.id)
            .first();
          if (mainSess) {
            return {
              status: 200,
              body: {
                ok: true,
                state: 'MAIN_RESULT',
                session: serializeSessionForClient(mainSess, JSON.parse(mainSess.state_json), nowMs),
              },
            };
          }
        }

        // Check expiration for waiting entries
        if (entry.status === 'WAITING' && nowMs > entry.expires_at) {
          await db
            .prepare(`UPDATE entries SET status = 'EXPIRED', updated_at = ? WHERE id = ?`)
            .bind(nowMs, entry.id)
            .run();
          return {
            status: 200,
            body: {
              ok: true,
              state: 'EXPIRED',
              message: '대기 시간이 만료되었어요. 학번과 입장 코드를 다시 입력해 주세요.',
            },
          };
        }

        if (entry.status === 'EXPIRED') {
          return {
            status: 200,
            body: {
              ok: true,
              state: 'EXPIRED',
              message: '대기 시간이 만료되었어요. 학번과 입장 코드를 다시 입력해 주세요.',
            },
          };
        }

        const allowance = await ensureAllowanceRow(db, entry.student_id, nowMs);
        const practiceUsed = allowance.practice_plays_used || 0;
        const practiceRemaining = Math.max(0, GAME_CONFIG.maxPracticePlays - practiceUsed);

        return {
          status: 200,
          body: {
            ok: true,
            state: 'WAITING',
            entry: {
              id: entry.id,
              studentId: entry.student_id,
              displayName: entry.display_name,
              grade: entry.grade,
              classNo: entry.class_no,
              studentNo: entry.student_no,
              name: entry.name,
              status: entry.status,
              expiresAt: entry.expires_at,
              practiceUsed,
              practiceRemaining,
              maxPractice: GAME_CONFIG.maxPracticePlays,
            },
          },
        };
      }

      return { status: 200, body: { ok: true, state: 'FIRST' } };
    },

    async startSession(entryId, mode, { deviceToken } = {}) {
      const nowMs = now();
      const presentedHash = await hashDeviceToken(deviceToken);
      if (mode !== 'PRACTICE' && mode !== 'MAIN') {
        return { status: 400, body: { ok: false, code: 'INVALID_MODE', message: '잘못된 게임 모드입니다.' } };
      }

      const entry = await db.prepare('SELECT * FROM entries WHERE id = ?').bind(entryId).first();
      if (!entry) {
        return { status: 404, body: { ok: false, code: 'ENTRY_NOT_FOUND', message: '입장 정보를 찾을 수 없어요.' } };
      }

      if (entry.status === 'WAITING' && nowMs > entry.expires_at) {
        await db
          .prepare(`UPDATE entries SET status = 'EXPIRED', updated_at = ? WHERE id = ?`)
          .bind(nowMs, entry.id)
          .run();
        return {
          status: 410,
          body: {
            ok: false,
            code: 'ENTRY_EXPIRED',
            message: '대기 시간이 만료되었어요. 학번과 입장 코드를 다시 입력해 주세요.',
          },
        };
      }

      if (entry.status !== 'WAITING') {
        return {
          status: 409,
          body: { ok: false, code: 'ENTRY_NOT_WAITING', message: '이미 진행 중이거나 완료된 입장입니다.' },
        };
      }

      // K6: a device-bound entry starts ONLY with the token it was issued to. A missing token (stripped header,
      // old client) is refused like a wrong one, so no running game can ever exist without a device binding.
      if (entry.device_hash && presentedHash !== entry.device_hash) {
        return { status: 403, body: { ok: false, code: 'DEVICE_MISMATCH', message: IN_USE_MESSAGE } };
      }

      await ensureAllowanceRow(db, entry.student_id, nowMs);
      const sessionId = generateId(mode === 'MAIN' ? 'main' : 'prac');
      let practiceIndex = null;

      if (mode === 'PRACTICE') {
        // Atomic practice count increment (cannot exceed 5 even under concurrency)
        const inc = await db
          .prepare(
            `UPDATE allowances
             SET practice_plays_used = practice_plays_used + 1, updated_at = ?
             WHERE student_id = ? AND practice_plays_used < ?`
          )
          .bind(nowMs, entry.student_id, GAME_CONFIG.maxPracticePlays)
          .run();

        if ((inc.meta?.changes ?? 0) === 0) {
          return {
            status: 400,
            body: {
              ok: false,
              code: 'PRACTICE_LIMIT_REACHED',
              message: '연습 횟수(5회)를 모두 사용했어요.',
            },
          };
        }

        // Atomically claim entry
        const claim = await db
          .prepare(
            `UPDATE entries
             SET status = 'IN_PRACTICE', active_session_id = ?, updated_at = ?
             WHERE id = ? AND status = 'WAITING' AND active_session_id IS NULL`
          )
          .bind(sessionId, nowMs, entry.id)
          .run();

        if ((claim.meta?.changes ?? 0) === 0) {
          await db
            .prepare(
              `UPDATE allowances SET practice_plays_used = MAX(0, practice_plays_used - 1), updated_at = ? WHERE student_id = ?`
            )
            .bind(nowMs, entry.student_id)
            .run();
          return {
            status: 409,
            body: { ok: false, code: 'ENTRY_BUSY', message: '이미 게임이 시작되었어요.' },
          };
        }

        const updatedAllowance = await db
          .prepare('SELECT practice_plays_used FROM allowances WHERE student_id = ?')
          .bind(entry.student_id)
          .first();
        practiceIndex = updatedAllowance.practice_plays_used;
      } else {
        // MAIN game: atomic play claim (cannot exceed 1 + extra_plays)
        const inc = await db
          .prepare(
            `UPDATE allowances
             SET main_plays_used = main_plays_used + 1, updated_at = ?
             WHERE student_id = ? AND main_plays_used < (1 + extra_plays)`
          )
          .bind(nowMs, entry.student_id)
          .run();

        if ((inc.meta?.changes ?? 0) === 0) {
          await db
            .prepare(
              `INSERT INTO blocked_attempts (student_id, display_name, reason, resolved, created_at)
               VALUES (?, ?, 'ALREADY_PLAYED', 0, ?)`
            )
            .bind(entry.student_id, entry.display_name, nowMs)
            .run();
          return {
            status: 403,
            body: {
              ok: false,
              code: 'ALREADY_PLAYED',
              message: '이미 플레이했어요. 담당자에게 문의하세요',
            },
          };
        }

        const claim = await db
          .prepare(
            `UPDATE entries
             SET status = 'IN_MAIN', active_session_id = ?, updated_at = ?
             WHERE id = ? AND status = 'WAITING' AND active_session_id IS NULL`
          )
          .bind(sessionId, nowMs, entry.id)
          .run();

        if ((claim.meta?.changes ?? 0) === 0) {
          await db
            .prepare(
              `UPDATE allowances SET main_plays_used = MAX(0, main_plays_used - 1), updated_at = ? WHERE student_id = ?`
            )
            .bind(nowMs, entry.student_id)
            .run();
          return {
            status: 409,
            body: { ok: false, code: 'ENTRY_BUSY', message: '이미 본게임이 시작되었어요.' },
          };
        }
      }

      const initialCard = drawUniformCard(cardRng);
      const state = createInitialSessionState(nowMs, mode);

      await db
        .prepare(
          `INSERT INTO sessions (
            id, entry_id, student_id, display_name, mode, status, practice_index,
            started_at, ended_at, vault, pot, streak, max_streak, final_score, grade_level,
            current_rank, current_suit, draw_count, tickets, last_seq, state_json, created_at, updated_at, device_hash
          ) VALUES (?, ?, ?, ?, ?, 'READY', ?, NULL, NULL, 0, ?, 0, 0, 0, 1, ?, ?, 0, 0, 0, ?, ?, ?, ?)`
        )
        .bind(
          sessionId,
          entry.id,
          entry.student_id,
          entry.display_name,
          mode,
          practiceIndex,
          GAME_CONFIG.basePot,
          initialCard.rank,
          initialCard.suit,
          JSON.stringify(state),
          nowMs,
          nowMs,
          // The session is bound to the phone that started it (resume needs this token).
          presentedHash || entry.device_hash || null
        )
        .run();

      await logMove(
        sessionId,
        0,
        {
          moveType: 'START',
          nextRank: initialCard.rank,
          nextSuit: initialCard.suit,
          outcome: mode,
          potAfter: GAME_CONFIG.basePot,
          vaultAfter: 0,
          streakAfter: 0,
          details: { mode, practiceIndex },
        },
        nowMs
      );

      const row = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sessionId).first();
      return {
        status: 200,
        body: {
          ok: true,
          showRulesOverlay: mode === 'PRACTICE' && practiceIndex === 1,
          session: serializeSessionForClient(row, state, nowMs),
        },
      };
    },

    async beginSession(sessionId) {
      const nowMs = now();
      const row = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sessionId).first();
      if (!row) {
        return { status: 404, body: { ok: false, code: 'SESSION_NOT_FOUND', message: '세션을 찾을 수 없어요.' } };
      }
      const state = JSON.parse(row.state_json);
      if (row.status === 'READY') {
        state.clock.lastTickAt = nowMs;
        await db
          .prepare(
            `UPDATE sessions SET status = 'ACTIVE', started_at = ?, state_json = ?, updated_at = ? WHERE id = ? AND status = 'READY'`
          )
          .bind(nowMs, JSON.stringify(state), nowMs, row.id)
          .run();
        row.status = 'ACTIVE';
        row.started_at = nowMs;
      }
      return {
        status: 200,
        body: { ok: true, session: serializeSessionForClient(row, state, nowMs) },
      };
    },

    async syncSession(sessionId) {
      const nowMs = now();
      const loaded = await loadSessionAndAdvance(sessionId, nowMs, { checkTimeout: true, useGrace: false });
      if (!loaded) {
        return { status: 404, body: { ok: false, code: 'SESSION_NOT_FOUND', message: '세션을 찾을 수 없어요.' } };
      }
      return {
        status: 200,
        body: {
          ok: true,
          timedOut: loaded.timedOut,
          session: serializeSessionForClient(loaded.session, loaded.state, nowMs),
        },
      };
    },

    async finishSession(sessionId) {
      const nowMs = now();
      const loaded = await loadSessionAndAdvance(sessionId, nowMs, { checkTimeout: false });
      if (!loaded) {
        return { status: 404, body: { ok: false, code: 'SESSION_NOT_FOUND', message: '세션을 찾을 수 없어요.' } };
      }
      if (loaded.session.status === 'FINISHED') {
        return {
          status: 200,
          body: { ok: true, session: serializeSessionForClient(loaded.session, loaded.state, nowMs) },
        };
      }
      // Only finalize on timeout if clock actually reached <= 0 (server-authoritative)
      if (loaded.state.clock.remainingMs > 0) {
        return {
          status: 200,
          body: {
            ok: true,
            notFinishedYet: true,
            session: serializeSessionForClient(loaded.session, loaded.state, nowMs),
          },
        };
      }
      const reason = loaded.state.clock.zeroedByPenalty ? 'DYNAMITE_TIMEOUT' : 'TIMEOUT';
      const finalized = await finalizeSession(loaded.session, loaded.state, nowMs, reason);
      if (finalized.conflict) {
        // An action committed first (e.g. a grace-window PREDICT). Re-read and answer from the fresh
        // state: timedOut is true ONLY together with a FINISHED session (N-05).
        const fresh = await loadSessionAndAdvance(sessionId, nowMs, { checkTimeout: true, useGrace: false });
        const finished = fresh.session.status === 'FINISHED';
        return {
          status: 200,
          body: {
            ok: true,
            timedOut: finished,
            ...(finished ? {} : { notFinishedYet: true }),
            session: serializeSessionForClient(fresh.session, fresh.state, nowMs),
          },
        };
      }
      return {
        status: 200,
        body: {
          ok: true,
          timedOut: true,
          session: serializeSessionForClient(finalized.session, finalized.state, nowMs),
        },
      };
    },

    async handleAction(sessionId, actionType, payload = {}) {
      const nowMs = now();
      const seq = Number(payload.seq);
      if (!Number.isInteger(seq) || seq <= 0) {
        return { status: 400, body: { ok: false, code: 'INVALID_SEQ', message: '유효한 요청 번호(seq)가 필요합니다.' } };
      }

      const loaded = await loadSessionAndAdvance(sessionId, nowMs, {
        checkTimeout: actionType !== 'CUTSCENE_END',
        useGrace: actionType === 'PREDICT' || actionType === 'CASHOUT',
      });
      if (!loaded) {
        return { status: 404, body: { ok: false, code: 'SESSION_NOT_FOUND', message: '세션을 찾을 수 없어요.' } };
      }

      const { session, state, timedOut } = loaded;

      // Seq deduplication: safely ignore duplicate/stale seq
      if (seq <= session.last_seq) {
        return {
          status: 200,
          body: {
            ok: true,
            deduped: true,
            timedOut: session.status === 'FINISHED',
            session: serializeSessionForClient(session, state, nowMs),
          },
        };
      }

      if (timedOut || session.status === 'FINISHED') {
        return {
          status: 200,
          body: {
            ok: true,
            timedOut: true,
            session: serializeSessionForClient(session, state, nowMs),
          },
        };
      }

      if (session.status === 'READY') {
        // Automatically transition READY -> ACTIVE on first real action
        session.status = 'ACTIVE';
        session.started_at = nowMs;
        state.clock.lastTickAt = nowMs;
        await db
          .prepare(
            `UPDATE sessions SET status = 'ACTIVE', started_at = ?, updated_at = ? WHERE id = ? AND status = 'READY'`
          )
          .bind(nowMs, nowMs, session.id)
          .run();
      }

      // Handle cutscene end explicitly
      if (actionType === 'CUTSCENE_END') {
        state.clock.cutscenePaused = false;
        state.clock.cutsceneMaxUntil = 0;
        state.clock.lastTickAt = nowMs;
        session.last_seq = seq;

        // If Dynamite explosion (or elapsed clock) dropped remainingMs to <= 0, immediately end game!
        if (state.clock.remainingMs <= 0) {
          const reason = state.clock.zeroedByPenalty ? 'DYNAMITE_TIMEOUT' : 'TIMEOUT';
          return finalizeFromAction(session, state, nowMs, reason, seq);
        }

        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        return {
          status: 200,
          body: { ok: true, session: serializeSessionForClient(session, state, nowMs) },
        };
      }

      // If another action comes in while cutscenePaused, resume clock cleanly and check 0s penalty first!
      if (state.clock.cutscenePaused) {
        state.clock.cutscenePaused = false;
        state.clock.cutsceneMaxUntil = 0;
        state.clock.lastTickAt = nowMs;
        if (state.clock.remainingMs <= 0) {
          const reason = state.clock.zeroedByPenalty ? 'DYNAMITE_TIMEOUT' : 'TIMEOUT';
          return finalizeFromAction(session, state, nowMs, reason, seq);
        }
      }

      // STORE ACTIONS (MAIN ONLY)
      if (actionType === 'STORE_ENTER') {
        if (session.mode !== 'MAIN') {
          return {
            status: 400,
            body: { ok: false, code: 'PRACTICE_ITEMS_DISABLED', message: '연습 모드에서는 아이템 사용 불가' },
          };
        }
        state.clock.inStore = true;
        state.lastEvent = { type: 'STORE_ENTER', at: nowMs };
        session.last_seq = seq;
        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        await logMove(
          session.id,
          seq,
          {
            moveType: 'STORE_ENTER',
            potBefore: session.pot,
            potAfter: session.pot,
            vaultBefore: session.vault,
            vaultAfter: session.vault,
            streakBefore: session.streak,
            streakAfter: session.streak,
          },
          nowMs
        );
        return { status: 200, body: { ok: true, session: serializeSessionForClient(session, state, nowMs) } };
      }

      if (actionType === 'STORE_EXIT') {
        if (session.mode !== 'MAIN') {
          return {
            status: 400,
            body: { ok: false, code: 'PRACTICE_ITEMS_DISABLED', message: '연습 모드에서는 아이템 사용 불가' },
          };
        }
        state.clock.inStore = false;
        state.lastEvent = { type: 'STORE_EXIT', at: nowMs };
        session.last_seq = seq;
        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        await logMove(
          session.id,
          seq,
          {
            moveType: 'STORE_EXIT',
            potBefore: session.pot,
            potAfter: session.pot,
            vaultBefore: session.vault,
            vaultAfter: session.vault,
            streakBefore: session.streak,
            streakAfter: session.streak,
          },
          nowMs
        );
        return { status: 200, body: { ok: true, session: serializeSessionForClient(session, state, nowMs) } };
      }

      if (actionType === 'STORE_BUY') {
        if (session.mode !== 'MAIN') {
          return {
            status: 400,
            body: { ok: false, code: 'PRACTICE_ITEMS_DISABLED', message: '연습 모드에서는 아이템 사용 불가' },
          };
        }
        if (!state.clock.inStore) {
          return {
            status: 400,
            body: { ok: false, code: 'NOT_IN_STORE', message: 'STORE에 들어간 뒤에 구매할 수 있어요.' },
          };
        }
        const itemId = payload.itemId;
        const item = ITEMS[itemId];
        if (!item) {
          return { status: 400, body: { ok: false, code: 'INVALID_ITEM', message: '존재하지 않는 아이템입니다.' } };
        }
        if (state.inventory.length >= GAME_CONFIG.maxInventorySlots) {
          return {
            status: 400,
            body: { ok: false, code: 'INVENTORY_FULL', message: '아이템 칸(최대 3개)이 가득 찼어요.' },
          };
        }
        const bought = state.purchaseCounts[itemId] || 0;
        if (bought >= item.maxPerGame) {
          return {
            status: 400,
            body: { ok: false, code: 'ITEM_SOLD_OUT', message: '구매 가능 횟수를 모두 사용했어요.' },
          };
        }
        if (session.tickets < item.price) {
          return {
            status: 400,
            body: { ok: false, code: 'INSUFFICIENT_TICKETS', message: '티켓이 부족해요.' },
          };
        }

        session.tickets -= item.price;
        state.purchaseCounts[itemId] = bought + 1;
        state.inventory.push(itemId);
        state.lastEvent = {
          type: 'STORE_BUY',
          itemId,
          itemName: item.name,
          price: item.price,
          at: nowMs,
        };
        session.last_seq = seq;

        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        await logMove(
          session.id,
          seq,
          {
            moveType: 'STORE_BUY',
            choice: itemId,
            outcome: 'BOUGHT',
            potBefore: session.pot,
            potAfter: session.pot,
            vaultBefore: session.vault,
            vaultAfter: session.vault,
            streakBefore: session.streak,
            streakAfter: session.streak,
            ticketsDelta: -item.price,
            details: { itemId, itemName: item.name, price: item.price },
          },
          nowMs
        );
        return { status: 200, body: { ok: true, session: serializeSessionForClient(session, state, nowMs) } };
      }

      if (actionType === 'ITEM_USE') {
        if (session.mode !== 'MAIN') {
          return {
            status: 400,
            body: { ok: false, code: 'PRACTICE_ITEMS_DISABLED', message: '연습 모드에서는 아이템 사용 불가' },
          };
        }
        if (state.clock.inStore) {
          return {
            status: 400,
            body: { ok: false, code: 'IN_STORE', message: '상점 밖에서만 아이템을 사용할 수 있어요.' },
          };
        }
        if (state.itemUsedThisDraw) {
          return {
            status: 400,
            body: {
              ok: false,
              code: 'ITEM_LIMIT_PER_DRAW',
              message: '카드 1장당 아이템은 1개만 사용할 수 있어요.',
            },
          };
        }

        const slotIndex = Number(payload.slotIndex);
        if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= state.inventory.length) {
          return { status: 400, body: { ok: false, code: 'INVALID_SLOT', message: '해당 슬롯에 아이템이 없어요.' } };
        }

        const itemId = state.inventory[slotIndex];
        const item = ITEMS[itemId];

        if (itemId === 'black_dice' && state.blackDicePending > 0) {
          return {
            status: 400,
            body: { ok: false, code: 'ALREADY_ACTIVE', message: '검은 주사위 효과가 이미 대기 중이에요.' },
          };
        }
        if (itemId === 'gold_chip' && state.goldChipActive) {
          return {
            status: 400,
            body: { ok: false, code: 'ALREADY_ACTIVE', message: '금도금 칩 효과가 이미 적용 중이에요.' },
          };
        }

        // Old Phone: validate a free future slot (1..5) BEFORE consuming the item or pausing the clock.
        let phoneAvailableOffsets = null;
        if (itemId === 'old_phone') {
          const baseNormalDraws = state.normalDrawCount || 0;
          phoneAvailableOffsets = [];
          for (let off = item.minOffset; off <= item.maxOffset; off++) {
            if (!state.phoneCommitments[baseNormalDraws + off]) phoneAvailableOffsets.push(off);
          }
          if (phoneAvailableOffsets.length === 0) {
            return {
              status: 400,
              body: {
                ok: false,
                code: 'PHONE_NO_SLOT',
                message: '앞으로 1~5번째 카드가 모두 예언되어 있어요. 지금은 낡은 전화기를 쓸 수 없어요.',
              },
            };
          }
        }

        const vaultBefore = session.vault;
        const potBefore = session.pot;
        const streakBefore = session.streak;

        // Consume item from slot & enforce 1 item per draw
        state.inventory.splice(slotIndex, 1);
        state.itemUsedThisDraw = true;

        // Pause 30s timer completely during item cutscene animation
        state.clock.cutscenePaused = true;
        state.clock.cutsceneMaxUntil = nowMs + item.cutsceneMs + 1500;
        state.clock.lastTickAt = nowMs;

        const effectResult = { itemId, itemName: item.name, cutsceneMs: item.cutsceneMs };
        let adminOnlyLogDetails = null;

        if (itemId === 'ice') {
          state.clock.freezeMs += item.freezeMs; // Cumulative with Dynamite dud!
          effectResult.freezeMs = item.freezeMs;
          effectResult.totalFreezeMs = Math.round(state.clock.freezeMs);
          effectResult.message = '타이머가 5초 동안 완전히 멈춰요!';
        } else if (itemId === 'battery') {
          state.clock.remainingMs += item.bonusMs; // Can exceed 30s!
          state.clock.zeroedByPenalty = false;
          effectResult.bonusMs = item.bonusMs;
          effectResult.message = '남은 시간이 즉시 +10초 충전되었어요!';
        } else if (itemId === 'dynamite') {
          const exploded = cryptoRandomFloat(itemRng) < item.explodeProb;
          effectResult.exploded = exploded;
          if (exploded) {
            state.clock.remainingMs = Math.max(0, state.clock.remainingMs - item.explodePenaltyMs);
            if (state.clock.remainingMs <= 0) {
              state.clock.remainingMs = 0;
              state.clock.zeroedByPenalty = true;
            }
            effectResult.deltaMs = -item.explodePenaltyMs;
            effectResult.willFinishAfterCutscene = state.clock.remainingMs <= 0;
            effectResult.message =
              state.clock.remainingMs <= 0
                ? '쾅! 다이너마이트 폭발로 시간이 0초가 되었어요!'
                : '쾅! 다이너마이트가 폭발해 -7초!';
          } else {
            state.clock.freezeMs += item.dudFreezeMs; // Cumulative with Ice!
            effectResult.freezeMs = item.dudFreezeMs;
            effectResult.totalFreezeMs = Math.round(state.clock.freezeMs);
            effectResult.message = '휴... 불발! 타이머가 7초 동안 정지해요!';
          }
        } else if (itemId === 'black_dice') {
          const roll = cryptoRandomInt(1, 6, itemRng);
          state.blackDicePending = roll;
          effectResult.roll = roll;
          effectResult.message = `검은 주사위 ${roll}! 다음 첫 예측 적중 시 +${roll}연승 점프!`;
        } else if (itemId === 'old_phone') {
          // Pick random unreserved offset among future normal cards 1..5 (validated above; never beyond 5)
          const baseNormalDraws = state.normalDrawCount || 0;
          const available = phoneAvailableOffsets;
          const offset = available[cryptoRandomInt(0, available.length - 1, itemRng)];
          const targetNormalDraw = baseNormalDraws + offset;
          const futureCard = drawUniformCard(cardRng);
          const band = getCardBand(futureCard.rank);
          state.phoneCommitments[targetNormalDraw] = {
            rank: futureCard.rank,
            suit: futureCard.suit,
            band,
          };
          state.phoneHints.push({ targetNormalDraw, band, fulfilled: false });

          // Client response strictly contains ONLY offset & band (ZERO rank/suit leakage!)
          effectResult.offset = offset;
          effectResult.drawsAhead = offset;
          effectResult.band = band;
          effectResult.bandLabel = band === 'HIGH_BAND' ? '높은 구간 (9~A)' : '낮은 구간 (2~8)';
          effectResult.message = `${offset}번째 일반 카드: ${effectResult.bandLabel}`;
          adminOnlyLogDetails = { ...effectResult, targetNormalDraw };
        } else if (itemId === 'gold_chip') {
          state.goldChipActive = true;
          effectResult.message = '다음 예측 적중 시 판돈 증가량 2배! (PUSH 이월 · 실패 시 금고 -50%)';
        } else if (itemId === 'rusty_coin') {
          const isHeads = cryptoRandomFloat(itemRng) < item.headsProb;
          const face = isHeads ? 'HEADS' : 'TAILS';
          state.rustyCoin = {
            face,
            remainingMs: item.durationMs,
          };
          effectResult.face = face;
          effectResult.durationMs = item.durationMs;
          effectResult.message = isHeads
            ? '앞면! 5초 동안 적중률 90% 황금 버프!'
            : '뒷면... 5초 동안 실패율 90% 저주!';
        } else if (itemId === 'lottery') {
          const stepsCount = Math.floor((item.maxReward - item.minReward) / item.step);
          const reward = item.minReward + cryptoRandomInt(0, stepsCount, itemRng) * item.step;
          session.vault += reward;
          effectResult.reward = reward;
          effectResult.message = `복권 당첨! +${reward}점이 금고로 즉시 적립되었어요!`;
        }

        state.lastEvent = {
          type: 'ITEM_USE',
          ...effectResult,
          at: nowMs,
        };
        session.last_seq = seq;

        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        await logMove(
          session.id,
          seq,
          {
            moveType: 'ITEM_USE',
            choice: itemId,
            outcome: itemId === 'dynamite'
              ? effectResult.exploded
                ? 'EXPLODE'
                : 'DUD'
              : itemId === 'rusty_coin'
                ? effectResult.face
                : 'USED',
            potBefore,
            potAfter: session.pot,
            vaultBefore,
            vaultAfter: session.vault,
            streakBefore,
            streakAfter: session.streak,
            details: adminOnlyLogDetails || effectResult,
          },
          nowMs
        );

        return {
          status: 200,
          body: {
            ok: true,
            effect: effectResult,
            session: serializeSessionForClient(session, state, nowMs),
          },
        };
      }

      if (actionType === 'CASHOUT') {
        if (state.clock.inStore) {
          return { status: 400, body: { ok: false, code: 'IN_STORE', message: '상점을 나온 뒤 CASH OUT 하세요.' } };
        }
        if (state.diceLockWinsNeeded > 0) {
          return {
            status: 400,
            body: {
              ok: false,
              code: 'CASHOUT_LOCKED_BY_DICE',
              message: `검은 주사위 벌칙: ${state.diceLockWinsNeeded}번 더 맞혀야 CASH OUT 할 수 있어요.`,
            },
          };
        }
        if (session.pot <= GAME_CONFIG.basePot) {
          return {
            status: 400,
            body: { ok: false, code: 'NOTHING_TO_CASHOUT', message: '잠글 점수가 없어요.' },
          };
        }

        const potBefore = session.pot;
        const vaultBefore = session.vault;
        const streakBefore = session.streak;
        const banked = session.pot - GAME_CONFIG.basePot;

        session.vault += banked;
        session.pot = GAME_CONFIG.basePot;
        session.streak = 0;
        session.last_seq = seq;

        state.lastEvent = {
          type: 'CASHOUT',
          banked,
          vaultAfter: session.vault,
          at: nowMs,
        };

        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        await logMove(
          session.id,
          seq,
          {
            moveType: 'CASHOUT',
            outcome: 'CASHOUT',
            prevRank: session.current_rank,
            prevSuit: session.current_suit,
            nextRank: session.current_rank,
            nextSuit: session.current_suit,
            potBefore,
            potAfter: session.pot,
            vaultBefore,
            vaultAfter: session.vault,
            streakBefore,
            streakAfter: 0,
            details: { banked },
          },
          nowMs
        );

        return {
          status: 200,
          body: {
            ok: true,
            banked,
            session: serializeSessionForClient(session, state, nowMs),
          },
        };
      }

      if (actionType === 'PREDICT') {
        if (state.clock.inStore) {
          return { status: 400, body: { ok: false, code: 'IN_STORE', message: '상점을 나온 뒤 예측해 주세요.' } };
        }
        const choice = payload.choice;
        if (choice !== 'HIGH' && choice !== 'LOW') {
          return { status: 400, body: { ok: false, code: 'INVALID_CHOICE', message: 'HIGH 또는 LOW를 선택해 주세요.' } };
        }
        if (!isChoiceAllowed(session.current_rank, choice)) {
          return {
            status: 400,
            body: {
              ok: false,
              code: 'IMPOSSIBLE_PREDICTION',
              message: choice === 'HIGH' ? 'A에서는 HIGH를 선택할 수 없어요.' : '2에서는 LOW를 선택할 수 없어요.',
            },
          };
        }

        const prevRank = session.current_rank;
        const prevSuit = session.current_suit;
        const potBefore = session.pot;
        const vaultBefore = session.vault;
        const streakBefore = session.streak;

        session.draw_count += 1;
        // NOTE (Q-10): the 1-item-per-draw flag is reset only when a REAL normal card is drawn
        // (below, after the joker check). A joker is not a card, so it must not reset the flag.

        // Every card draw in MAIN awards +1 ticket (including PUSH & JOKER)
        const ticketsDelta = session.mode === 'MAIN' ? GAME_CONFIG.ticketsPerDraw : 0;
        session.tickets += ticketsDelta;

        // Check JOKER TRAP (MAIN mode only):
        // - vault < 400 => 0% (no accumulation, no trigger)
        // - Before 1st trigger & vault >= 400 => +2% per draw up to 20% cap
        // - After 1st trigger => fixed 2% when vault >= 400, 0% when vault < 400
        let jokerTriggered = false;
        let rolledJokerProb = 0;
        if (session.mode === 'MAIN' && session.vault >= JOKER_CONFIG.minVaultToArm) {
          if ((state.jokerTriggers || 0) === 0) {
            state.jokerProb = Math.min(
              JOKER_CONFIG.maxProb,
              Number(((state.jokerProb || 0) + JOKER_CONFIG.probStepPerDraw).toFixed(4))
            );
            rolledJokerProb = state.jokerProb;
          } else {
            state.jokerProb = JOKER_CONFIG.postTriggerProb;
            rolledJokerProb = JOKER_CONFIG.postTriggerProb;
          }

          if (cryptoRandomFloat(jokerRng) < rolledJokerProb) {
            jokerTriggered = true;
          }
        }

        if (jokerTriggered) {
          // Remaining vault = Math.floor(vault * 0.1) (90% wiped, integer floor)
          const wipedVault = Math.floor((session.vault * 10) / 100);
          const lostVault = session.vault - wipedVault;
          session.vault = wipedVault;
          state.jokerTriggers = (state.jokerTriggers || 0) + 1;
          state.jokerProb = JOKER_CONFIG.postTriggerProb;

          // Important exceptions on Joker:
          // - POT and streak remain untouched!
          // - Black Dice (pending & 2-win lock) and Gold Chip remain untouched (no double penalty)!
          // - Old Phone normalDrawCount is NOT incremented (Joker excluded from phone sequence count)!
          // - Fresh normal card (2~A) automatically opens right after Joker!
          const freshCard = drawUniformCard(cardRng);
          session.current_rank = freshCard.rank;
          session.current_suit = freshCard.suit;

          // Pause 30s timer completely during Joker clown cutscene
          state.clock.cutscenePaused = true;
          state.clock.cutsceneMaxUntil = nowMs + JOKER_CONFIG.cutsceneMs + 1500;
          state.clock.lastTickAt = nowMs;

          state.lastEvent = {
            type: 'JOKER',
            choice,
            prevCard: { rank: prevRank, suit: prevSuit },
            nextCard: freshCard,
            vaultBefore,
            vaultAfter: session.vault,
            lostVault,
            cutsceneMs: JOKER_CONFIG.cutsceneMs,
            at: nowMs,
          };
          session.last_seq = seq;

          if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
          await logMove(
            session.id,
            seq,
            {
              moveType: 'JOKER',
              choice,
              prevRank,
              prevSuit,
              nextRank: freshCard.rank,
              nextSuit: freshCard.suit,
              outcome: 'JOKER',
              potBefore,
              potAfter: session.pot,
              vaultBefore,
              vaultAfter: session.vault,
              streakBefore,
              streakAfter: session.streak,
              ticketsDelta,
              details: { lostVault, jokerTriggers: state.jokerTriggers, rolledJokerProb },
            },
            nowMs
          );

          return {
            status: 200,
            body: {
              ok: true,
              outcome: 'JOKER',
              joker: {
                lostVault,
                vaultAfter: session.vault,
                freshCard,
                cutsceneMs: JOKER_CONFIG.cutsceneMs,
              },
              session: serializeSessionForClient(session, state, nowMs),
            },
          };
        }

        // Real normal card draw: reset the 1-item-per-draw flag here (not on jokers).
        state.itemUsedThisDraw = false;

        // Normal card draw: increment normalDrawCount (Old Phone sequence index!)
        const nextNormalDraw = (state.normalDrawCount || 0) + 1;
        state.normalDrawCount = nextNormalDraw;

        const committedCard = state.phoneCommitments[nextNormalDraw] || null;

        // Draw next normal card:
        // Priority 1: Old Phone reserved card (skips Rusty Coin!)
        // Priority 2: Rusty Coin 5s active effect (with A/2 no-lose-card safety fallback!)
        // Priority 3: Uniform independent 1/13 draw
        let nextCard;
        let usedPhoneProphecy = false;
        let usedRustyCoin = null;

        if (committedCard) {
          nextCard = { rank: committedCard.rank, suit: committedCard.suit };
          delete state.phoneCommitments[nextNormalDraw];
          for (const hint of state.phoneHints) {
            const target = hint.targetNormalDraw ?? hint.targetDraw;
            if (target === nextNormalDraw) hint.fulfilled = true;
          }
          usedPhoneProphecy = true;
        } else if (state.rustyCoin && state.rustyCoin.remainingMs > 0) {
          const face = state.rustyCoin.face;
          const winRanks = [];
          const loseRanks = [];
          for (let rk = MIN_RANK; rk <= MAX_RANK; rk++) {
            if ((choice === 'HIGH' && rk > prevRank) || (choice === 'LOW' && rk < prevRank)) {
              winRanks.push(rk);
            } else if ((choice === 'HIGH' && rk < prevRank) || (choice === 'LOW' && rk > prevRank)) {
              loseRanks.push(rk);
            }
          }

          // Exception 3: Current card is A (LOW) or 2 (HIGH) -> physically 0 losing ranks exist!
          if (loseRanks.length === 0) {
            if (face === 'TAILS') {
              // Spec explicit rule: on A or 2 when TAILS is active, perform normal 1/13 uniform draw (PUSH possible)
              nextCard = drawUniformCard(cardRng);
              usedRustyCoin = { face, fallbackUniform: true };
            } else {
              // HEADS: 90% win from winRanks; 10% non-win branch safely falls back to normal uniform draw
              const wantWin = cryptoRandomFloat(itemRng) < ITEMS.rusty_coin.headsWinProb;
              if (wantWin && winRanks.length > 0) {
                const chosenRank = winRanks[cryptoRandomInt(0, winRanks.length - 1, cardRng)];
                const chosenSuit = SUITS[cryptoRandomInt(0, SUITS.length - 1, cardRng)];
                nextCard = { rank: chosenRank, suit: chosenSuit };
                usedRustyCoin = { face, wantWin: true };
              } else {
                nextCard = drawUniformCard(cardRng);
                usedRustyCoin = { face, wantWin: false, fallbackUniform: true };
              }
            }
          } else {
            // Normal card (3..13): 90:10 (HEADS) or 10:90 (TAILS) without PUSH
            const winProb = face === 'HEADS' ? ITEMS.rusty_coin.headsWinProb : ITEMS.rusty_coin.tailsWinProb;
            const wantWin = cryptoRandomFloat(itemRng) < winProb;
            const pool = wantWin ? winRanks : loseRanks;
            const chosenRank = pool[cryptoRandomInt(0, pool.length - 1, cardRng)];
            const chosenSuit = SUITS[cryptoRandomInt(0, SUITS.length - 1, cardRng)];
            nextCard = { rank: chosenRank, suit: chosenSuit };
            usedRustyCoin = { face, wantWin };
          }
        } else {
          nextCard = drawUniformCard(cardRng);
        }

        const outcome = evaluatePrediction(prevRank, nextCard.rank, choice);
        session.current_rank = nextCard.rank;
        session.current_suit = nextCard.suit;

        let gain = 0;
        let isJackpot = false;
        let blackDiceTriggered = null;
        let blackDiceExpiredNoPenalty = false;
        let blackDicePenaltyLostVault = 0;
        let goldChipUsed = false;
        let goldChipCarriedOver = false;
        let goldChipPenaltyLostVault = 0;
        let failPenaltyLostVault = 0;

        if (outcome === 'WIN') {
          const hadDiceLock = state.diceLockWinsNeeded > 0;
          const steps = state.blackDicePending > 0 ? state.blackDicePending : 1;
          const doubleGain = Boolean(state.goldChipActive);
          // Note: difficulty factor `d` ALWAYS uses original card probability (Section 4.3), even under Rusty Coin!
          gain = calculateWinGain(prevRank, choice, session.streak, steps, doubleGain);

          session.streak += steps;
          session.pot += gain;
          if (session.streak > session.max_streak) {
            session.max_streak = session.streak;
          }
          isJackpot = session.streak >= 5;

          if (doubleGain) {
            goldChipUsed = true;
            state.goldChipActive = false;
          }

          if (state.blackDicePending > 0) {
            blackDiceTriggered = state.blackDicePending;
            state.blackDicePending = 0;
            // Penalty after jump: CASH OUT locked until 2 more High/Low wins
            state.diceLockWinsNeeded = ITEMS.black_dice.lockWinsNeeded;
          } else if (hadDiceLock) {
            state.diceLockWinsNeeded = Math.max(0, state.diceLockWinsNeeded - 1);
          }
        } else if (outcome === 'PUSH') {
          // 1) If Black Dice was waiting on its FIRST prediction: expires WITHOUT 60% penalty!
          if (state.blackDicePending > 0) {
            state.blackDicePending = 0;
            blackDiceExpiredNoPenalty = true;
          }

          // 2) If Black Dice 2-win lock penalty was active: PUSH counts as failure!
          //    Resets pot=100, streak=0 AND removes 60% of vault (remaining = Math.floor(vault * 0.4))!
          if (state.diceLockWinsNeeded > 0) {
            session.pot = GAME_CONFIG.basePot;
            session.streak = 0;
            const keptVault = Math.floor((session.vault * 40) / 100);
            blackDicePenaltyLostVault = session.vault - keptVault;
            session.vault = keptVault;
            state.diceLockWinsNeeded = 0;
          }

          // 3) Gold Chip on PUSH: NEVER penalizes and NEVER disappears — carries over to next prediction!
          if (state.goldChipActive) {
            goldChipCarriedOver = true;
          }
        } else {
          // LOSE
          session.pot = GAME_CONFIG.basePot;
          session.streak = 0;

          // If Black Dice was waiting on its FIRST prediction: expires WITHOUT 60% penalty!
          if (state.blackDicePending > 0) {
            state.blackDicePending = 0;
            blackDiceExpiredNoPenalty = true;
          }

          // Sequential penalty deduction when BOTH Black Dice lock (60%) and Gold Chip (50%) fail together:
          // Step 1: afterDice = Math.floor(vault * 0.4)
          // Step 2: afterChip = Math.floor(afterDice * 0.5)
          if (state.diceLockWinsNeeded > 0) {
            const afterDice = Math.floor((session.vault * 40) / 100);
            blackDicePenaltyLostVault = session.vault - afterDice;
            session.vault = afterDice;
            state.diceLockWinsNeeded = 0;
          }

          if (state.goldChipActive) {
            const afterChip = Math.floor((session.vault * 50) / 100);
            goldChipPenaltyLostVault = session.vault - afterChip;
            session.vault = afterChip;
            state.goldChipActive = false;
          }

          // Section 4.2: ordinary failure cuts vault by 5% — only when no item penalty fired this turn
          // (Black Dice 60% / Gold Chip 50% replace it, never stack). Applies in PRACTICE too.
          if (blackDicePenaltyLostVault === 0 && goldChipPenaltyLostVault === 0) {
            const afterFail = applyFailVaultCut(session.vault);
            failPenaltyLostVault = session.vault - afterFail;
            session.vault = afterFail;
          }
        }

        state.lastEvent = {
          type: 'PREDICT',
          choice,
          outcome,
          prevCard: { rank: prevRank, suit: prevSuit },
          nextCard,
          gain,
          isJackpot,
          ticketsDelta,
          usedPhoneProphecy,
          usedRustyCoin,
          blackDiceTriggered,
          blackDiceExpiredNoPenalty,
          blackDicePenaltyLostVault,
          goldChipUsed,
          goldChipCarriedOver,
          goldChipPenaltyLostVault,
          failPenaltyLostVault,
          at: nowMs,
        };
        session.last_seq = seq;

        if (!(await saveSession(session, state, nowMs))) return conflictResponse(session.id, seq, nowMs);
        await logMove(
          session.id,
          seq,
          {
            moveType: 'PREDICT',
            choice,
            prevRank,
            prevSuit,
            nextRank: nextCard.rank,
            nextSuit: nextCard.suit,
            outcome,
            potBefore,
            potAfter: session.pot,
            vaultBefore,
            vaultAfter: session.vault,
            streakBefore,
            streakAfter: session.streak,
            ticketsDelta,
            details: {
              gain,
              isJackpot,
              usedPhoneProphecy,
              usedRustyCoin,
              blackDiceTriggered,
              blackDiceExpiredNoPenalty,
              blackDicePenaltyLostVault,
              goldChipUsed,
              goldChipCarriedOver,
              goldChipPenaltyLostVault,
              failPenaltyLostVault,
            },
          },
          nowMs
        );

        return {
          status: 200,
          body: {
            ok: true,
            outcome,
            gain,
            nextCard,
            isJackpot,
            blackDiceTriggered,
            blackDiceExpiredNoPenalty,
            blackDicePenaltyLostVault,
            goldChipCarriedOver,
            goldChipPenaltyLostVault,
            failPenaltyLostVault,
            vaultLost: Math.max(0, vaultBefore - session.vault),
            session: serializeSessionForClient(session, state, nowMs),
          },
        };
      }

      return { status: 400, body: { ok: false, code: 'UNKNOWN_ACTION', message: '알 수 없는 요청입니다.' } };
    },
  };
}
