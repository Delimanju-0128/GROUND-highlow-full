import { GAME_CONFIG, ITEMS, ITEM_ORDER, JOKER_CONFIG } from '../../../shared/config.js';
import {
  SUITS,
  MIN_RANK,
  MAX_RANK,
  calculateGrade,
  calculateWinGain,
  cryptoRandomFloat,
  cryptoRandomInt,
  difficultyFactor,
  drawUniformCard,
  evaluatePrediction,
  generateId,
  getCardBand,
  isChoiceAllowed,
  validateStudentInput,
} from '../../../shared/rules.js';
import { ensureAllowanceRow, loadSettings } from '../../../shared/db-helpers.js';

export function createInitialSessionState(nowMs, mode) {
  return {
    clock: {
      remainingMs: GAME_CONFIG.mainDurationMs,
      freezeMs: 0,
      lastTickAt: nowMs,
      inStore: false,
      cutscenePaused: false,
      cutsceneMaxUntil: 0,
    },
    inventory: [],          // array of item IDs (max 3)
    purchaseCounts: {},     // { [itemId]: count }
    itemUsedThisDraw: false,
    blackDicePending: 0,    // 0 or 1..6
    diceLockWinsNeeded: 0,  // 0, 1, or 2
    goldChipActive: false,
    rustyCoin: null,        // null or { face: 'HEADS'|'TAILS', remainingMs }
    phoneCommitments: {},   // server-secret: { [targetDraw]: { rank, suit, band } }
    phoneHints: [],         // client-visible: [{ targetDraw, band, fulfilled }]
    jokerProb: 0,
    jokerTriggers: 0,
    itemsDisabled: mode !== 'MAIN',
    lastEvent: null,
  };
}

export function advanceClock(state, nowMs) {
  const clock = state.clock;
  if (!clock) return;
  const dtTotal = Math.max(0, nowMs - clock.lastTickAt);
  if (dtTotal === 0) return;

  let dtActive = 0;

  if (clock.cutscenePaused) {
    if (nowMs <= clock.cutsceneMaxUntil) {
      // Entire interval paused for cutscene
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

  // Rusty coin 5s buff runs during non-cutscene active play (even if timer frozen)
  if (state.rustyCoin && state.rustyCoin.remainingMs > 0) {
    state.rustyCoin.remainingMs = Math.max(0, state.rustyCoin.remainingMs - dtActive);
    if (state.rustyCoin.remainingMs <= 0) {
      state.rustyCoin = null;
    }
  }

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

  // Never expose committed card ranks/suits from phoneCommitments!
  const activePhoneHints = (effectiveState.phoneHints || [])
    .filter((h) => !h.fulfilled && h.targetDraw > sessionRow.draw_count)
    .map((h) => ({
      targetDraw: h.targetDraw,
      drawsAhead: h.targetDraw - sessionRow.draw_count,
      band: h.band,
      label: h.band === 'HIGH_BAND' ? '높은 구간 (9~A)' : '낮은 구간 (2~8)',
    }));

  const remainingMs = Math.max(0, Math.round(effectiveState.clock.remainingMs));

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
    currentCard: {
      rank: sessionRow.current_rank,
      suit: sessionRow.current_suit,
    },
    drawCount: sessionRow.draw_count,
    tickets: sessionRow.tickets,
    lastSeq: sessionRow.last_seq,
    serverNow: nowMs,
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
      jokerProbPercent:
        sessionRow.mode === 'MAIN' ? Math.round((effectiveState.jokerProb || 0) * 100) : 0,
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
        `INSERT INTO moves (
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

  async function finalizeSession(sessionRow, state, nowMs, reason = 'TIMEOUT') {
    if (sessionRow.status === 'FINISHED') {
      return { session: sessionRow, state };
    }

    const finalScore = sessionRow.vault; // Unbanked pot disappears on timeout
    const gradeLevel = calculateGrade(finalScore);
    state.clock.remainingMs = Math.max(0, state.clock.remainingMs);
    if (reason === 'TIMEOUT') {
      state.clock.remainingMs = 0;
    }
    state.clock.inStore = false;
    state.clock.cutscenePaused = false;
    state.lastEvent = {
      type: 'FINISHED',
      reason,
      finalScore,
      gradeLevel,
      at: nowMs,
    };

    const updateRes = await db
      .prepare(
        `UPDATE sessions
         SET status = 'FINISHED', ended_at = ?, pot = ?, streak = 0,
             final_score = ?, grade_level = ?, state_json = ?, updated_at = ?
         WHERE id = ? AND status != 'FINISHED'`
      )
      .bind(
        nowMs,
        GAME_CONFIG.basePot,
        finalScore,
        gradeLevel,
        JSON.stringify(state),
        nowMs,
        sessionRow.id
      )
      .run();

    if ((updateRes.meta?.changes ?? 0) > 0) {
      await logMove(
        sessionRow.id,
        sessionRow.last_seq + 1,
        {
          moveType: 'TIMEOUT',
          outcome: reason,
          potBefore: sessionRow.pot,
          potAfter: GAME_CONFIG.basePot,
          vaultBefore: sessionRow.vault,
          vaultAfter: finalScore,
          streakBefore: sessionRow.streak,
          streakAfter: 0,
          details: { reason, finalScore, gradeLevel },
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
          .prepare(
            `UPDATE entries SET status = 'COMPLETED', updated_at = ? WHERE id = ?`
          )
          .bind(nowMs, sessionRow.entry_id)
          .run();
      } else {
        // Practice ended: return entry to WAITING if not expired
        await db
          .prepare(
            `UPDATE entries SET status = 'WAITING', active_session_id = NULL, updated_at = ? WHERE id = ? AND status = 'IN_PRACTICE'`
          )
          .bind(nowMs, sessionRow.entry_id)
          .run();
      }
    }

    const fresh = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sessionRow.id).first();
    return { session: fresh, state: JSON.parse(fresh.state_json) };
  }

  async function loadSessionAndAdvance(sessionId, nowMs, { checkTimeout = true, useGrace = false } = {}) {
    const row = await db.prepare('SELECT * FROM sessions WHERE id = ?').bind(sessionId).first();
    if (!row) return null;
    const state = JSON.parse(row.state_json);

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
      const threshold = useGrace ? -GAME_CONFIG.networkGraceMs : 0;
      if (checkTimeout && state.clock.remainingMs <= threshold) {
        const finalized = await finalizeSession(row, state, nowMs, 'TIMEOUT');
        return { ...finalized, timedOut: true };
      }
    }

    return { session: row, state, timedOut: false };
  }

  async function saveSession(session, state, nowMs) {
    await db
      .prepare(
        `UPDATE sessions
         SET vault = ?, pot = ?, streak = ?, max_streak = ?,
             current_rank = ?, current_suit = ?, draw_count = ?, tickets = ?,
             last_seq = ?, state_json = ?, updated_at = ?
         WHERE id = ?`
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
        session.id
      )
      .run();
  }

  return {
    async getPublicConfig() {
      const settings = await loadSettings(db);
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
          entryExpiryMinutes: settings.entry_expiry_minutes,
          ranges: {
            grade_min: settings.grade_min,
            grade_max: settings.grade_max,
            class_min: settings.class_min,
            class_max: settings.class_max,
            number_min: settings.number_min,
            number_max: settings.number_max,
          },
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
      const validation = validateStudentInput(input || {}, settings);
      if (!validation.ok) {
        return { status: 400, body: { ok: false, code: 'INVALID_INPUT', message: validation.error } };
      }

      const { grade, classNo, studentNo, name, studentId, displayName } = validation;
      const allowance = await ensureAllowanceRow(db, studentId, nowMs);

      const allowedPlays = 1 + (allowance.extra_plays || 0);
      if ((allowance.main_plays_used || 0) >= allowedPlays) {
        // Check if student currently has an unfinished MAIN session to resume?
        const activeMain = await db
          .prepare(
            `SELECT * FROM sessions WHERE student_id = ? AND mode = 'MAIN' AND status != 'FINISHED' ORDER BY created_at DESC LIMIT 1`
          )
          .bind(studentId)
          .first();
        if (activeMain) {
          const loaded = await loadSessionAndAdvance(activeMain.id, nowMs);
          if (loaded && loaded.session.status !== 'FINISHED') {
            return {
              status: 200,
              body: {
                ok: true,
                state: 'GAME',
                entryId: loaded.session.entry_id,
                session: serializeSessionForClient(loaded.session, loaded.state, nowMs),
              },
            };
          }
        }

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

      // Expire any previous WAITING entries for this student
      await db
        .prepare(
          `UPDATE entries SET status = 'EXPIRED', updated_at = ? WHERE student_id = ? AND status = 'WAITING'`
        )
        .bind(nowMs, studentId)
        .run();

      const expiryMinutes = Math.max(1, Number(settings.entry_expiry_minutes) || 30);
      const expiresAt = nowMs + expiryMinutes * 60 * 1000;
      const entryId = generateId('ent');

      await db
        .prepare(
          `INSERT INTO entries (
            id, student_id, grade, class_no, student_no, name, display_name,
            status, active_session_id, created_at, expires_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'WAITING', NULL, ?, ?, ?)`
        )
        .bind(entryId, studentId, grade, classNo, studentNo, name, displayName, nowMs, expiresAt, nowMs)
        .run();

      const practiceUsed = allowance.practice_plays_used || 0;
      const practiceRemaining = Math.max(0, GAME_CONFIG.maxPracticePlays - practiceUsed);

      return {
        status: 200,
        body: {
          ok: true,
          state: 'WAITING',
          entry: {
            id: entryId,
            studentId,
            displayName,
            grade,
            classNo,
            studentNo,
            name,
            status: 'WAITING',
            expiresAt,
            practiceUsed,
            practiceRemaining,
            maxPractice: GAME_CONFIG.maxPracticePlays,
            allowedMainPlays: allowedPlays,
            mainPlaysUsed: allowance.main_plays_used || 0,
          },
        },
      };
    },

    async resume({ entryId, sessionId }) {
      const nowMs = now();

      if (sessionId) {
        const loaded = await loadSessionAndAdvance(sessionId, nowMs);
        if (loaded) {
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
              message: '대기 시간이 만료되었어요. 학번을 다시 입력해 주세요.',
            },
          };
        }

        if (entry.status === 'EXPIRED') {
          return {
            status: 200,
            body: {
              ok: true,
              state: 'EXPIRED',
              message: '대기 시간이 만료되었어요. 학번을 다시 입력해 주세요.',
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

    async startSession(entryId, mode) {
      const nowMs = now();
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
            message: '대기 시간이 만료되었어요. 학번을 다시 입력해 주세요.',
          },
        };
      }

      if (entry.status !== 'WAITING') {
        return {
          status: 409,
          body: { ok: false, code: 'ENTRY_NOT_WAITING', message: '이미 진행 중이거나 완료된 입장입니다.' },
        };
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
          // Roll back practice increment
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
            current_rank, current_suit, draw_count, tickets, last_seq, state_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'READY', ?, NULL, NULL, 0, ?, 0, 0, 0, 1, ?, ?, 0, 0, 0, ?, ?, ?)`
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
          nowMs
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
      const finalized = await finalizeSession(loaded.session, loaded.state, nowMs, 'TIMEOUT');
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

      const loaded = await loadSessionAndAdvance(sessionId, nowMs, { checkTimeout: true, useGrace: true });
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
          .prepare(`UPDATE sessions SET status = 'ACTIVE', started_at = ?, updated_at = ? WHERE id = ?`)
          .bind(nowMs, nowMs, session.id)
          .run();
      }

      // Handle cutscene end explicitly
      if (actionType === 'CUTSCENE_END') {
        state.clock.cutscenePaused = false;
        state.clock.cutsceneMaxUntil = 0;
        state.clock.lastTickAt = nowMs;
        session.last_seq = seq;
        await saveSession(session, state, nowMs);
        return {
          status: 200,
          body: { ok: true, session: serializeSessionForClient(session, state, nowMs) },
        };
      }

      // If another action comes in while cutscenePaused, resume clock cleanly at nowMs
      if (state.clock.cutscenePaused) {
        state.clock.cutscenePaused = false;
        state.clock.cutsceneMaxUntil = 0;
        state.clock.lastTickAt = nowMs;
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
        await saveSession(session, state, nowMs);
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
        await saveSession(session, state, nowMs);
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

        await saveSession(session, state, nowMs);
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

        if (itemId === 'ice') {
          state.clock.freezeMs += item.freezeMs;
          effectResult.freezeMs = item.freezeMs;
          effectResult.message = '타이머가 5초 동안 얼어붙었어요!';
        } else if (itemId === 'battery') {
          state.clock.remainingMs += item.bonusMs; // Can exceed 30s!
          effectResult.bonusMs = item.bonusMs;
          effectResult.message = '남은 시간이 +10초 충전되었어요!';
        } else if (itemId === 'dynamite') {
          const exploded = cryptoRandomFloat(itemRng) < item.explodeProb;
          effectResult.exploded = exploded;
          if (exploded) {
            state.clock.remainingMs = Math.max(0, state.clock.remainingMs - item.explodePenaltyMs);
            effectResult.deltaMs = -item.explodePenaltyMs;
            effectResult.message = '쾅! 다이너마이트가 폭발해 -7초!';
          } else {
            state.clock.freezeMs += item.dudFreezeMs;
            effectResult.freezeMs = item.dudFreezeMs;
            effectResult.message = '휴... 불발! 타이머가 7초 동안 정지해요!';
          }
        } else if (itemId === 'black_dice') {
          const roll = cryptoRandomInt(1, 6, itemRng);
          state.blackDicePending = roll;
          effectResult.roll = roll;
          effectResult.message = `검은 주사위 ${roll}! 다음 승리 시 즉시 ${roll}연승 처리!`;
        } else if (itemId === 'old_phone') {
          // Pick random future offset in 1..5 not already committed (expand if all 1..5 committed)
          const available = [];
          for (let off = item.minOffset; off <= item.maxOffset; off++) {
            const target = session.draw_count + off;
            if (!state.phoneCommitments[target]) available.push(off);
          }
          let offset;
          if (available.length > 0) {
            offset = available[cryptoRandomInt(0, available.length - 1, itemRng)];
          } else {
            let off = item.maxOffset + 1;
            while (state.phoneCommitments[session.draw_count + off]) off++;
            offset = off;
          }
          const targetDraw = session.draw_count + offset;
          const futureCard = drawUniformCard(cardRng);
          const band = getCardBand(futureCard.rank);
          state.phoneCommitments[targetDraw] = {
            rank: futureCard.rank,
            suit: futureCard.suit,
            band,
          };
          state.phoneHints.push({ targetDraw, band, fulfilled: false });
          effectResult.offset = offset;
          effectResult.targetDraw = targetDraw;
          effectResult.band = band;
          effectResult.bandLabel = band === 'HIGH_BAND' ? '높은 구간 (9~A)' : '낮은 구간 (2~8)';
          effectResult.message = `${offset}장 뒤 카드: ${effectResult.bandLabel}`;
        } else if (itemId === 'gold_chip') {
          state.goldChipActive = true;
          effectResult.message = '다음 승리 팟 획득량 2배! (패배 시 금고 -50%)';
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
            ? '앞면! 5초 동안 승률 90% 황금 버프!'
            : '뒷면... 5초 동안 패배 확률 90% 저주!';
        } else if (itemId === 'lottery') {
          const stepsCount = Math.floor((item.maxReward - item.minReward) / item.step);
          const reward = item.minReward + cryptoRandomInt(0, stepsCount, itemRng) * item.step;
          session.vault += reward;
          effectResult.reward = reward;
          effectResult.message = `복권 당첨! +${reward}점이 금고로 직행했어요!`;
        }

        state.lastEvent = {
          type: 'ITEM_USE',
          ...effectResult,
          at: nowMs,
        };
        session.last_seq = seq;

        await saveSession(session, state, nowMs);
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
            details: effectResult,
          },
          nowMs
        );

        // If dynamite explosion reduced remaining time to 0, finalize after cutscene or check?
        // Keep clock at 0; cutscene plays and then next sync/finish ends cleanly (or if already 0, allow cutscene to show explosion first!).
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
              message: `검은 주사위 패널티: ${state.diceLockWinsNeeded}연승 더 성공해야 CASH OUT 할 수 있어요.`,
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

        await saveSession(session, state, nowMs);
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

        const nextDrawIndex = session.draw_count + 1;
        session.draw_count = nextDrawIndex;
        // Every card draw resets the 1-item-per-draw flag
        state.itemUsedThisDraw = false;

        // Every card draw in MAIN awards +1 ticket (including PUSH & JOKER)
        const ticketsDelta = session.mode === 'MAIN' ? GAME_CONFIG.ticketsPerDraw : 0;
        session.tickets += ticketsDelta;

        const committedCard = state.phoneCommitments[nextDrawIndex] || null;

        // Check JOKER TRAP (MAIN mode only, vault >= minVaultToArm, never override a phone-committed card)
        let jokerTriggered = false;
        if (session.mode === 'MAIN' && session.vault >= JOKER_CONFIG.minVaultToArm) {
          state.jokerProb = Math.min(
            JOKER_CONFIG.maxProb,
            Number(((state.jokerProb || 0) + JOKER_CONFIG.probStepPerDraw).toFixed(4))
          );
          if (!committedCard && cryptoRandomFloat(jokerRng) < state.jokerProb) {
            jokerTriggered = true;
          }
        }

        if (jokerTriggered) {
          const keepPct = Math.round((1 - JOKER_CONFIG.vaultWipeRatio) * 100);
          const wipedVault = Math.floor((session.vault * keepPct) / 100);
          const lostVault = session.vault - wipedVault;
          session.vault = wipedVault;
          state.jokerTriggers = (state.jokerTriggers || 0) + 1;
          if (JOKER_CONFIG.resetProbOnTrigger) {
            state.jokerProb = 0;
          }

          // Present a fresh normal card so play continues
          const freshCard = drawUniformCard(cardRng);
          session.current_rank = freshCard.rank;
          session.current_suit = freshCard.suit;

          // Pause timer during Joker pop-up cutscene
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

          await saveSession(session, state, nowMs);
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
              details: { lostVault, jokerTriggers: state.jokerTriggers },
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

        // Draw next normal card (respecting phone commitment, then rusty coin bias, else uniform)
        let nextCard;
        let usedPhoneProphecy = false;
        let usedRustyCoin = null;

        if (committedCard) {
          nextCard = { rank: committedCard.rank, suit: committedCard.suit };
          delete state.phoneCommitments[nextDrawIndex];
          for (const hint of state.phoneHints) {
            if (hint.targetDraw === nextDrawIndex) hint.fulfilled = true;
          }
          usedPhoneProphecy = true;
        } else if (state.rustyCoin && state.rustyCoin.remainingMs > 0) {
          const face = state.rustyCoin.face;
          const winProb = face === 'HEADS' ? ITEMS.rusty_coin.headsWinProb : ITEMS.rusty_coin.tailsWinProb;
          const wantWin = cryptoRandomFloat(itemRng) < winProb;

          const winRanks = [];
          const loseRanks = [];
          for (let rk = MIN_RANK; rk <= MAX_RANK; rk++) {
            if ((choice === 'HIGH' && rk > prevRank) || (choice === 'LOW' && rk < prevRank)) {
              winRanks.push(rk);
            } else if ((choice === 'HIGH' && rk < prevRank) || (choice === 'LOW' && rk > prevRank)) {
              loseRanks.push(rk);
            }
          }

          const pool = wantWin ? winRanks : loseRanks.length > 0 ? loseRanks : [prevRank];
          const chosenRank = pool[cryptoRandomInt(0, pool.length - 1, cardRng)];
          const chosenSuit = SUITS[cryptoRandomInt(0, SUITS.length - 1, cardRng)];
          nextCard = { rank: chosenRank, suit: chosenSuit };
          usedRustyCoin = { face, wantWin };
        } else {
          nextCard = drawUniformCard(cardRng);
        }

        const outcome = evaluatePrediction(prevRank, nextCard.rank, choice);
        session.current_rank = nextCard.rank;
        session.current_suit = nextCard.suit;

        let gain = 0;
        let isJackpot = false;
        let blackDiceTriggered = null;
        let blackDicePenaltyLostVault = 0;
        let goldChipUsed = false;
        let goldChipPenaltyLostVault = 0;

        if (outcome === 'WIN') {
          const hadDiceLock = state.diceLockWinsNeeded > 0;
          const steps = state.blackDicePending > 0 ? state.blackDicePending : 1;
          const doubleGain = Boolean(state.goldChipActive);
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
            // Penalty: CASH OUT locked until 2 more consecutive High/Low wins
            state.diceLockWinsNeeded = ITEMS.black_dice.lockWinsNeeded;
          } else if (hadDiceLock) {
            state.diceLockWinsNeeded = Math.max(0, state.diceLockWinsNeeded - 1);
          }
        } else if (outcome === 'PUSH') {
          // Pot & streak unchanged, +1 ticket already awarded in MAIN!
          // Check 검은 주사위 2-win penalty lock: PUSH fails the penalty and removes 60% of vault!
          if (state.diceLockWinsNeeded > 0) {
            const keepPct = Math.round((1 - ITEMS.black_dice.failVaultLossRatio) * 100);
            const keptVault = Math.floor((session.vault * keepPct) / 100);
            blackDicePenaltyLostVault = session.vault - keptVault;
            session.vault = keptVault;
            state.diceLockWinsNeeded = 0;
          }
        } else {
          // LOSE
          session.pot = GAME_CONFIG.basePot;
          session.streak = 0;

          if (state.blackDicePending > 0) {
            state.blackDicePending = 0;
          }

          if (state.diceLockWinsNeeded > 0) {
            const keepPct = Math.round((1 - ITEMS.black_dice.failVaultLossRatio) * 100);
            const keptVault = Math.floor((session.vault * keepPct) / 100);
            blackDicePenaltyLostVault = session.vault - keptVault;
            session.vault = keptVault;
            state.diceLockWinsNeeded = 0;
          }

          if (state.goldChipActive) {
            const keepPct = Math.round((1 - ITEMS.gold_chip.failVaultLossRatio) * 100);
            const keptVault = Math.floor((session.vault * keepPct) / 100);
            goldChipPenaltyLostVault = session.vault - keptVault;
            session.vault = keptVault;
            state.goldChipActive = false;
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
          blackDicePenaltyLostVault,
          goldChipUsed,
          goldChipPenaltyLostVault,
          at: nowMs,
        };
        session.last_seq = seq;

        await saveSession(session, state, nowMs);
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
              blackDicePenaltyLostVault,
              goldChipUsed,
              goldChipPenaltyLostVault,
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
            blackDicePenaltyLostVault,
            goldChipPenaltyLostVault,
            session: serializeSessionForClient(session, state, nowMs),
          },
        };
      }

      return { status: 400, body: { ok: false, code: 'UNKNOWN_ACTION', message: '알 수 없는 요청입니다.' } };
    },
  };
}
