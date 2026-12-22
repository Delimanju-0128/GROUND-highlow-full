import { sound } from './audio.js';
import {
  HERO_EMBLEM_SVG,
  ORNATE_CORNER_SVG,
  SILVER_SAFE_SVG,
  STORE_COTTAGE_SVG,
  getItemSvg,
  renderPotChipsSvg,
} from './svg-assets.js';

const STORAGE_KEY = 'ghl_v14_player_state';

const GRADE_TIERS = {
  1: '아이언',
  2: '브론즈',
  3: '실버',
  4: '골드',
  5: '플래티넘',
  6: '에메랄드',
  7: '다이아몬드',
  8: '마스터',
  9: '그랜드마스터',
  10: '챌린저',
};

const appState = {
  config: null,
  entry: null,
  session: null,
  seq: 0,
  selectedGrade: 1,
  lastEntryCode: '',
  busy: false,
  inStore: false,
  cutsceneActive: false,
  lastWarnSec: null,
  localTimerRemainingMs: 30000,
  localFreezeMs: 0,
  localRustyMs: 0,
  lastFrameAt: 0,
  rafId: null,
  syncTimerId: null,
  clockIntervalId: null,
  pendingRequests: 0,
};

const $ = (id) => document.getElementById(id);

function rankLabel(rank) {
  if (rank === 11) return 'J';
  if (rank === 12) return 'Q';
  if (rank === 13) return 'K';
  if (rank === 14) return 'A';
  return String(rank);
}

function tierNameOf(gradeLevel) {
  return GRADE_TIERS[Number(gradeLevel)] || GRADE_TIERS[1];
}

function multiplierText(streak) {
  let m = 1;
  if (streak === 1) m = 1.5;
  else if (streak === 2) m = 2;
  else if (streak === 3) m = 3;
  else if (streak === 4) m = 5;
  else if (streak === 5) m = 10;
  else if (streak > 5) m = 10 + 5 * (streak - 5);
  return `×${m.toFixed(1)}`;
}

function formatTimerMs(ms) {
  const clamped = Math.max(0, Math.ceil(ms / 1000));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatNum(n) {
  return Number(n || 0).toLocaleString('ko-KR');
}

// Round-3: short names so 16px slot labels never ellipsize (full name stays in aria-label)
const SLOT_SHORT_NAMES = { ice: '얼음', battery: '배터리', dynamite: '다이너', black_dice: '주사위', old_phone: '전화기', gold_chip: '금칩', rusty_coin: '동전', lottery: '복권' };

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Server-issued device token (R3-01): kept apart from the entry/session ref so it survives clearLocalRef().
// It proves "this is the phone that entered / started the game"; the server never re-uses an entry or resumes
// a running game for a phone without it.
const DEVICE_TOKEN_KEY = 'ghl_device_token';
// In-memory copy: with K6 the server refuses to start a game without the token, so a phone whose localStorage
// is blocked (private mode / in-app browsers) must still send the token it got from /api/entry this page load.
let memDeviceToken = null;
function loadDeviceToken() {
  try {
    const t = localStorage.getItem(DEVICE_TOKEN_KEY);
    if (t && /^[a-f0-9]{32}$/.test(t)) return t;
  } catch {
    // storage unavailable: fall back to the in-memory token
  }
  return memDeviceToken;
}
function saveDeviceToken(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token)) return;
  memDeviceToken = token;
  try {
    localStorage.setItem(DEVICE_TOKEN_KEY, token);
  } catch {
    // ignore
  }
}

function saveLocalRef() {
  try {
    const payload = {
      entryId: appState.entry?.id || appState.session?.entryId || null,
      sessionId: appState.session?.id || null,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // ignore storage quota errors
  }
}

function loadLocalRef() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function clearLocalRef() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // ignore
  }
}

async function api(path, options = {}) {
  appState.pendingRequests += 1;
  const slowTimer = setTimeout(() => {
    if (appState.pendingRequests > 0) {
      $('net-connecting-pill')?.classList.remove('hidden');
    }
  }, 1500);

  try {
    const deviceToken = loadDeviceToken();
    const res = await fetch(path, {
      ...options,
      headers: {
        'content-type': 'application/json',
        ...(deviceToken ? { 'x-device-token': deviceToken } : {}),
        ...(options.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({ ok: false, message: '서버 응답 오류' }));
    return { status: res.status, data };
  } catch {
    return { status: 0, data: { ok: false, code: 'NETWORK_ERROR', message: '네트워크 연결을 확인해 주세요.' } };
  } finally {
    clearTimeout(slowTimer);
    appState.pendingRequests = Math.max(0, appState.pendingRequests - 1);
    if (appState.pendingRequests === 0) {
      $('net-connecting-pill')?.classList.add('hidden');
    }
  }
}

function nextSeq() {
  appState.seq = Math.max(appState.seq, appState.session?.lastSeq || 0) + 1;
  return appState.seq;
}

function showScreen(screenId) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.remove('active'));
  const el = $(screenId);
  if (el) el.classList.add('active');
}

function openModal({ title, bodyHtml, actions }) {
  $('modal-title').textContent = title;
  $('modal-body').innerHTML = bodyHtml;
  const actionsEl = $('modal-actions');
  actionsEl.innerHTML = '';
  for (const act of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = act.primary ? 'btn-primary btn-gold-3d' : 'btn-secondary btn-wood-3d';
    btn.textContent = act.label;
    btn.addEventListener('click', () => {
      closeModal();
      act.onClick?.();
    });
    actionsEl.appendChild(btn);
  }
  $('modal-overlay').classList.remove('hidden');
}

function closeModal() {
  $('modal-overlay').classList.add('hidden');
}

function showFloatDelta(containerId, text, negative = false) {
  const layer = $(containerId);
  if (!layer) return;
  const el = document.createElement('div');
  el.className = `float-delta${negative ? ' negative' : ''}`;
  el.textContent = text;
  layer.appendChild(el);
  setTimeout(() => el.remove(), 1100);
}

function triggerVaultAnimation(deltaText, negative = false) {
  const safeEl = $('prop-safe');
  if (!safeEl) return;
  if (negative) {
    safeEl.classList.remove('vault-hit');
    void safeEl.offsetWidth;
    safeEl.classList.add('vault-hit');
    setTimeout(() => safeEl.classList.remove('vault-hit'), 550);
  } else {
    safeEl.classList.add('vault-open');
    setTimeout(() => safeEl.classList.remove('vault-open'), 1100);
  }
  if (deltaText) showFloatDelta('safe-float-layer', deltaText, negative);
}

function triggerPotAnimation(type) {
  const chipsEl = $('pot-chips-visual');
  if (!chipsEl) return;
  chipsEl.classList.remove('pot-bounce', 'pot-scatter');
  void chipsEl.offsetWidth;
  if (type === 'WIN') chipsEl.classList.add('pot-bounce');
  else if (type === 'LOSE') chipsEl.classList.add('pot-scatter');
}

/* =====================================================================
   ENTRY FORM (Grade 1~3, Class 1~10, Number 1~35, Name, Entry Code)
   ===================================================================== */
function setupEntryForm() {
  const ranges = appState.config?.ranges || {
    grade_min: 1,
    grade_max: 3,
    class_min: 1,
    class_max: 10,
    number_min: 1,
    number_max: 35,
  };

  const gradeWrap = $('grade-buttons');
  gradeWrap.innerHTML = '';
  appState.selectedGrade = ranges.grade_min;

  for (let g = ranges.grade_min; g <= ranges.grade_max; g++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `grade-btn${g === appState.selectedGrade ? ' selected' : ''}`;
    btn.textContent = `${g}학년`;
    btn.dataset.grade = String(g);
    btn.addEventListener('click', () => {
      sound.unlock();
      appState.selectedGrade = g;
      gradeWrap.querySelectorAll('.grade-btn').forEach((b) => {
        b.classList.toggle('selected', Number(b.dataset.grade) === g);
      });
      updateEntryPreview();
    });
    gradeWrap.appendChild(btn);
  }

  const classSel = $('select-class');
  classSel.innerHTML = '';
  for (let c = ranges.class_min; c <= ranges.class_max; c++) {
    const opt = document.createElement('option');
    opt.value = String(c);
    opt.textContent = `${c}반`;
    classSel.appendChild(opt);
  }

  const numSel = $('select-number');
  numSel.innerHTML = '';
  for (let n = ranges.number_min; n <= ranges.number_max; n++) {
    const opt = document.createElement('option');
    opt.value = String(n);
    opt.textContent = `${n}번`;
    numSel.appendChild(opt);
  }

  classSel.addEventListener('change', updateEntryPreview);
  numSel.addEventListener('change', updateEntryPreview);
  $('input-name').addEventListener('input', updateEntryPreview);
  updateEntryPreview();
}

function updateEntryPreview() {
  const g = appState.selectedGrade;
  const c = Number($('select-class').value || 1);
  const n = Number($('select-number').value || 1);
  const name = ($('input-name').value || '').trim();
  const sid = `${g}${String(c).padStart(2, '0')}${String(n).padStart(2, '0')}`;
  $('entry-preview-text').textContent = `${sid}_${name}`;
}

function showEntryError(msg, focusFieldId = null) {
  const el = $('entry-error');
  document.querySelectorAll('#entry-form .field-input.field-invalid').forEach((f) => {
    f.classList.remove('field-invalid');
    f.removeAttribute('aria-invalid');
  });
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
    return;
  }
  el.textContent = msg;
  el.classList.remove('hidden');
  if (focusFieldId) {
    const field = $(focusFieldId);
    if (field) {
      field.classList.add('field-invalid');
      field.setAttribute('aria-invalid', 'true');
      field.focus();
      if (typeof field.select === 'function') field.select();
    }
  }
}

const ENTRY_CODE_ERRORS = new Set(['ENTRY_CODE_REQUIRED', 'INVALID_ENTRY_CODE']);

async function submitEntryForm(e) {
  e.preventDefault();
  sound.unlock();
  showEntryError('');

  const grade = appState.selectedGrade;
  const classNo = Number($('select-class').value);
  const studentNo = Number($('select-number').value);
  const name = ($('input-name').value || '').trim();
  const entryCode = ($('input-entry-code').value || '').trim();

  if (!name || !/^[가-힣A-Za-z]{1,10}$/.test(name)) {
    showEntryError('이름은 한글 또는 영문 1~10자로 입력해 주세요 (특수문자·공백·이모지 불가).', 'input-name');
    return;
  }
  if (!entryCode) {
    showEntryError('담당자에게 안내받은 입장 코드를 입력해 주세요.', 'input-entry-code');
    return;
  }

  const studentId = `${grade}${String(classNo).padStart(2, '0')}${String(studentNo).padStart(2, '0')}`;
  const displayName = `${studentId}_${name}`;

  openModal({
    title: '학번 · 이름 확인',
    bodyHtml: `
      <div><strong>${grade}학년 ${classNo}반 ${studentNo}번 ${escapeHtml(name)}</strong> 맞나요?</div>
      <div class="confirm-id-pill">표시명: ${escapeHtml(displayName)}</div>
    `,
    actions: [
      { label: '수정', primary: false },
      {
        label: '맞아요',
        primary: true,
        onClick: async () => {
          const { data } = await api('/api/entry', {
            method: 'POST',
            // Same phone = the x-device-token header (sent by api()) or this phone's own entry id: re-submitting
            // the form here returns the same entry. Any other phone, even with the same name, gets ENTRY_IN_USE.
            body: JSON.stringify({
              grade,
              classNo,
              studentNo,
              name,
              entryCode,
              currentEntryId: appState.entry?.id || loadLocalRef().entryId || undefined,
            }),
          });
          if (!data.ok) {
            // Wrong/missing entry code: highlight + focus the code field so it can be fixed right away.
            // MAIN_IN_PROGRESS / ENTRY_IN_USE (409): this student id is already live on another device —
            // the server never hands that entry/session over; staff can release it from the admin page.
            showEntryError(
              data.message || '입장에 실패했어요.',
              ENTRY_CODE_ERRORS.has(data.code) ? 'input-entry-code' : null
            );
            return;
          }
          appState.lastEntryCode = entryCode;
          saveDeviceToken(data.deviceToken);
          if (data.state === 'GAME' && data.session) {
            // Same phone re-submitted mid-game (R3-06): straight back to that running game.
            appState.entry = null;
            enterGameScreen(data.session, false);
            saveLocalRef();
            return;
          }
          appState.entry = data.entry;
          appState.session = null;
          saveLocalRef();
          renderWaitingScreen();
        },
      },
    ],
  });
}

/* =====================================================================
   WAITING SCREEN
   ===================================================================== */
function renderWaitingScreen() {
  const entry = appState.entry;
  if (!entry) {
    showScreen('screen-first');
    return;
  }
  $('waiting-display-name').textContent = entry.displayName;
  $('waiting-practice-count').textContent = `${entry.practiceRemaining}/${entry.maxPractice}`;
  $('btn-start-practice').disabled = entry.practiceRemaining <= 0;
  $('waiting-error').classList.add('hidden');
  showScreen('screen-waiting');
}

async function handleStartPractice() {
  if (!appState.entry || appState.busy) return;
  sound.unlock();
  appState.busy = true;
  const { data } = await api(`/api/entries/${encodeURIComponent(appState.entry.id)}/start-practice`, {
    method: 'POST',
  });
  appState.busy = false;
  if (!data.ok) {
    if (data.code === 'ENTRY_EXPIRED') {
      clearLocalRef();
      showScreen('screen-entry');
      showEntryError(data.message);
      return;
    }
    $('waiting-error').textContent = data.message || '연습 시작 실패';
    $('waiting-error').classList.remove('hidden');
    return;
  }

  appState.session = data.session;
  appState.seq = data.session.lastSeq || 0;
  saveLocalRef();

  if (data.showRulesOverlay) {
    openModal({
      title: 'GROUND 하이로우 규칙',
      bodyHtml: `
        <ul class="rules-list">
          <li>현재 카드보다 다음 카드가 높으면 <strong>▲ HIGH</strong>, 낮으면 <strong>▼ LOW</strong>! (2 최저 ~ A 최고)</li>
          <li>같은 숫자면 <strong>PUSH</strong> (판돈·연승 유지). 5연승 달성 시 <strong>JACKPOT!</strong></li>
          <li>예측이 틀리면 판돈 100·연승 0으로 돌아가고 <strong>금고 -5%</strong> (소수점 버림).</li>
          <li><strong>CASH OUT</strong>을 누르면 판돈 수익이 왼쪽 금고(VAULT)에 안전하게 저장돼요.</li>
          <li>30초가 끝나면 판돈은 사라지고 <strong>금고에 저장된 점수만 최종 점수</strong>가 돼요.</li>
          <li><strong>연습 모드에서는 아이템·STORE·조커 함정카드가 비활성화</strong>돼요.</li>
        </ul>
      `,
      actions: [
        {
          label: '이해했어요 · 시작!',
          primary: true,
          onClick: () => enterGameScreen(data.session, true),
        },
      ],
    });
  } else {
    enterGameScreen(data.session, true);
  }
}

function handleStartMainPrompt() {
  if (!appState.entry || appState.busy) return;
  sound.unlock();
  openModal({
    title: '본게임 시작',
    bodyHtml: '<strong>본게임은 한 번뿐이에요.</strong><br/>시작할까요?',
    actions: [
      { label: '취소', primary: false },
      {
        label: '본게임 시작!',
        primary: true,
        onClick: async () => {
          appState.busy = true;
          const { data } = await api(`/api/entries/${encodeURIComponent(appState.entry.id)}/start-main`, {
            method: 'POST',
          });
          appState.busy = false;
          if (!data.ok) {
            if (data.code === 'ENTRY_EXPIRED') {
              clearLocalRef();
              showScreen('screen-entry');
              showEntryError(data.message);
              return;
            }
            $('waiting-error').textContent = data.message || '본게임 시작 실패';
            $('waiting-error').classList.remove('hidden');
            return;
          }
          appState.session = data.session;
          appState.seq = data.session.lastSeq || 0;
          saveLocalRef();
          enterGameScreen(data.session, true);
        },
      },
    ],
  });
}

/* =====================================================================
   GAME TABLETOP & REALTIME CLOCK LOOP
   ===================================================================== */
function stopGameLoops() {
  if (appState.rafId) {
    cancelAnimationFrame(appState.rafId);
    appState.rafId = null;
  }
  if (appState.syncTimerId) {
    clearInterval(appState.syncTimerId);
    appState.syncTimerId = null;
  }
}

async function enterGameScreen(session, playReadyIntro = false) {
  stopGameLoops();
  appState.session = session;
  appState.seq = Math.max(appState.seq, session.lastSeq || 0);
  appState.inStore = Boolean(session.timer?.inStore);
  appState.cutsceneActive = false;
  appState.lastWarnSec = null;
  syncLocalClockFromSession(session);

  $('store-overlay').classList.toggle('hidden', !appState.inStore);
  showScreen('screen-game');
  renderTabletop();

  if (session.status === 'READY' && playReadyIntro) {
    const overlay = $('ready-overlay');
    $('ready-mode-label').textContent =
      session.mode === 'PRACTICE' ? `연습 ${session.practiceIndex}/${session.maxPractice}` : '본게임';
    $('ready-text').textContent = 'READY';
    overlay.classList.remove('hidden');

    await new Promise((r) => setTimeout(r, 650));
    $('ready-text').textContent = 'START!';
    sound.playWin(false);
    await new Promise((r) => setTimeout(r, 350));

    const { data } = await api(`/api/sessions/${encodeURIComponent(session.id)}/begin`, { method: 'POST' });
    overlay.classList.add('hidden');
    if (data.ok && data.session) {
      appState.session = data.session;
      syncLocalClockFromSession(data.session);
      renderTabletop();
    }
  } else if (session.status === 'READY') {
    const { data } = await api(`/api/sessions/${encodeURIComponent(session.id)}/begin`, { method: 'POST' });
    if (data.ok && data.session) {
      appState.session = data.session;
      syncLocalClockFromSession(data.session);
      renderTabletop();
    }
  }

  startGameLoops();
}

// Anti-forgery clock: anchored to the SERVER time (session.serverNow) and advanced with the
// monotonic performance.now(), so changing the phone's clock/timezone cannot fake the result screen.
function anchorServerClock(session) {
  if (session && Number.isFinite(session.serverNow)) {
    appState.serverClock = { serverMs: session.serverNow, perfMs: performance.now() };
  }
}

function serverNowMs() {
  const c = appState.serverClock;
  if (!c) return null;
  return c.serverMs + (performance.now() - c.perfMs);
}

function syncLocalClockFromSession(session) {
  anchorServerClock(session);
  if (!session?.timer) return;
  appState.localTimerRemainingMs = session.timer.remainingMs;
  appState.localFreezeMs = session.timer.freezeMs || 0;
  appState.localRustyMs = session.effects?.rustyCoin?.remainingMs || 0;
  appState.lastFrameAt = performance.now();
}

function startGameLoops() {
  stopGameLoops();
  appState.lastFrameAt = performance.now();

  const tick = (nowPerf) => {
    const s = appState.session;
    if (!s || s.status === 'FINISHED') return;
    const dt = Math.max(0, nowPerf - appState.lastFrameAt);
    appState.lastFrameAt = nowPerf;

    const isPaused = appState.cutsceneActive || s.timer?.cutscenePaused || s.status !== 'ACTIVE';
    if (!isPaused) {
      if (appState.localRustyMs > 0) {
        const prevCeil = Math.ceil(appState.localRustyMs / 1000);
        appState.localRustyMs = Math.max(0, appState.localRustyMs - dt);
        const nextCeil = Math.ceil(appState.localRustyMs / 1000);
        if (nextCeil !== prevCeil) renderEffectsRow();
      }
      let dtClock = dt;
      // When frozen (Ice / Dynamite dud), timer stays completely frozen even inside STORE!
      if (appState.localFreezeMs > 0) {
        const used = Math.min(appState.localFreezeMs, dtClock);
        appState.localFreezeMs -= used;
        dtClock -= used;
      }
      if (dtClock > 0) {
        const rate = appState.inStore ? 0.5 : 1.0;
        appState.localTimerRemainingMs = Math.max(0, appState.localTimerRemainingMs - dtClock * rate);
      }
    }

    renderTimerUI();

    if (appState.localTimerRemainingMs <= 0 && !appState.cutsceneActive) {
      // Auto-close STORE immediately on reaching 0s inside STORE!
      if (appState.inStore) {
        appState.inStore = false;
        $('store-overlay').classList.add('hidden');
      }
      if (!appState.busy) {
        requestSessionFinish();
        return;
      }
    }

    appState.rafId = requestAnimationFrame(tick);
  };

  appState.rafId = requestAnimationFrame(tick);

  // Periodic authoritative sync every 3s
  appState.syncTimerId = setInterval(async () => {
    const s = appState.session;
    if (!s || s.status === 'FINISHED' || appState.busy || appState.cutsceneActive) return;
    const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/sync`);
    if (data.ok && data.session) {
      appState.session = data.session;
      syncLocalClockFromSession(data.session);
      if (data.session.status === 'FINISHED') {
        handleSessionFinished(data.session);
      } else {
        renderTabletop();
      }
    }
  }, 3000);
}

async function requestSessionFinish() {
  const s = appState.session;
  if (!s || appState.busy) return;
  appState.busy = true;
  const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/finish`, { method: 'POST' });
  appState.busy = false;
  if (data.ok && data.session) {
    appState.session = data.session;
    syncLocalClockFromSession(data.session);
    if (data.session.status === 'FINISHED') {
      handleSessionFinished(data.session);
    } else {
      startGameLoops();
    }
  } else {
    // Retry shortly if transient network hiccup occurred
    setTimeout(() => {
      if (appState.session && appState.session.status !== 'FINISHED') {
        startGameLoops();
      }
    }, 500);
  }
}

function renderTimerUI() {
  const rem = appState.localTimerRemainingMs;
  const formatted = formatTimerMs(rem);
  $('timer-digits').textContent = formatted;
  $('store-timer-readout').textContent = formatted;

  const chassis = $('timer-chassis');
  const frozen = appState.localFreezeMs > 0;
  const warning = !frozen && rem > 0 && rem <= 5000;

  chassis.classList.toggle('frozen', frozen);
  chassis.classList.toggle('warning', warning);
  $('timer-frost-overlay').classList.toggle('hidden', !frozen);

  const badge = $('timer-rate-badge');
  if (frozen) {
    badge.textContent = `❄️ ${Math.ceil(appState.localFreezeMs / 1000)}s`;
    badge.classList.remove('hidden');
  } else if (appState.inStore) {
    badge.textContent = '0.5x';
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  // Dynamic STORE header rate pill: reflects complete freeze if frozen while in STORE!
  const storePill = $('store-rate-pill');
  if (storePill) {
    if (frozen) {
      storePill.textContent = `❄️ 정지 유지 (${Math.ceil(appState.localFreezeMs / 1000)}초)`;
      storePill.classList.add('frozen');
    } else {
      storePill.textContent = '⏱️ 0.5x 감속 중';
      storePill.classList.remove('frozen');
    }
  }

  if (warning && !appState.cutsceneActive) {
    const sec = Math.ceil(rem / 1000);
    if (sec !== appState.lastWarnSec && sec >= 1 && sec <= 5) {
      appState.lastWarnSec = sec;
      sound.playTimerWarn();
    }
  }
}

function renderEffectsRow() {
  const s = appState.session;
  const fxRow = $('hud-effects-row');
  if (!s || !fxRow) return;
  const fx = s.effects || {};
  const pills = [];
  if (fx.blackDicePending > 0) {
    pills.push(`<span class="effect-pill buff">🎲 주사위 ${fx.blackDicePending} 대기</span>`);
  }
  if (fx.diceLockWinsNeeded > 0) {
    pills.push(`<span class="effect-pill danger">🔒 CASH OUT 잠금 (${fx.diceLockWinsNeeded}회 적중 필요)</span>`);
  }
  if (fx.goldChipActive) {
    pills.push(`<span class="effect-pill buff">💰 금도금 칩 2×</span>`);
  }
  if (fx.rustyCoin && appState.localRustyMs > 0) {
    const isHeads = fx.rustyCoin.face === 'HEADS';
    pills.push(
      `<span class="effect-pill ${isHeads ? 'buff' : 'danger'}">${isHeads ? '✨ 적중 90%' : '☠️ 실패 90%'} (${Math.ceil(appState.localRustyMs / 1000)}s)</span>`
    );
  }
  fxRow.innerHTML = pills.join('');
}

function renderTabletop(animateCard = false) {
  const s = appState.session;
  if (!s) return;

  const isPractice = s.mode === 'PRACTICE';

  // Practice banners (top bar + table badge)
  $('practice-top-bar').classList.toggle('hidden', !isPractice);
  $('practice-table-badge').classList.toggle('hidden', !isPractice);
  if (isPractice) {
    const label = `연습 ${s.practiceIndex}/${s.maxPractice}`;
    $('practice-badge-top').textContent = label;
    $('practice-table-badge').textContent = label;
  }

  // HUD
  $('hud-display-name').textContent = s.displayName;
  const modePill = $('hud-mode-pill');
  modePill.textContent = '본게임';
  modePill.classList.toggle('hidden', isPractice);
  renderEffectsRow();

  // Phone hints (only sequence offset & band — never actual rank/suit)
  const hintStrip = $('phone-hint-strip');
  const hints = s.effects?.phoneHints || [];
  if (hints.length > 0 && !isPractice) {
    hintStrip.innerHTML = hints
      .map((h) => `📞 ${h.drawsAhead}번째 일반 카드: <strong>${escapeHtml(h.label)}</strong>`)
      .join(' · ');
    hintStrip.classList.remove('hidden');
  } else {
    hintStrip.classList.add('hidden');
  }

  // Vault & Pot
  const fx = s.effects || {};
  $('vault-value').textContent = formatNum(s.vault);
  $('pot-value').textContent = formatNum(s.pot);
  $('pot-chips-visual').innerHTML = renderPotChipsSvg(s.pot, Boolean(fx.goldChipActive));
  $('pot-zone').classList.toggle('gold-chip-armed', Boolean(fx.goldChipActive));

  // Streak & Joker probability (Joker only arms when vault >= 400 in MAIN!)
  $('streak-pill').textContent = `연승 ${s.streak} · ${multiplierText(s.streak)}${s.streak >= 5 ? ' JACKPOT' : ''}`;
  const jokerPill = $('joker-warn-pill');
  if (!isPractice) {
    jokerPill.textContent =
      s.vault >= 400 ? `🃏 조커 ${fx.jokerProbPercent || 0}%` : '🃏 조커 0% (400점~)';
    jokerPill.classList.remove('hidden');
  } else {
    jokerPill.classList.add('hidden');
  }

  // Current Card
  const cardEl = $('current-card');
  const rLabel = rankLabel(s.currentCard.rank);
  const suit = s.currentCard.suit;
  const isRed = suit === '♥' || suit === '♦';
  cardEl.classList.toggle('suit-red', isRed);
  cardEl.querySelectorAll('.c-rank').forEach((el) => (el.textContent = rLabel));
  cardEl.querySelectorAll('.c-suit').forEach((el) => (el.textContent = suit));
  cardEl.querySelector('.card-center-suit').textContent = suit;

  if (animateCard) {
    cardEl.classList.remove('card-flip');
    void cardEl.offsetWidth;
    cardEl.classList.add('card-flip');
    const deckTop = $('next-card-back');
    deckTop.classList.remove('dealing');
    void deckTop.offsetWidth;
    deckTop.classList.add('dealing');
  }

  // Controls
  const lowBtn = $('btn-low');
  const highBtn = $('btn-high');
  const cashBtn = $('btn-cashout');

  const lowPrev = s.previews?.LOW || { allowed: false, difficulty: 0, gain: 0 };
  const highPrev = s.previews?.HIGH || { allowed: false, difficulty: 0, gain: 0 };
  const controlsLocked = appState.busy || appState.inStore || appState.cutsceneActive || s.status !== 'ACTIVE';

  lowBtn.disabled = controlsLocked || !lowPrev.allowed;
  highBtn.disabled = controlsLocked || !highPrev.allowed;
  cashBtn.disabled = controlsLocked || !s.canCashOut;

  lowBtn.classList.toggle('dice-highlight', fx.blackDicePending > 0 && lowPrev.allowed);
  highBtn.classList.toggle('dice-highlight', fx.blackDicePending > 0 && highPrev.allowed);

  $('low-preview').textContent = lowPrev.allowed
    ? `성공 시 +${formatNum(lowPrev.gain)}`
    : '선택 불가';
  $('high-preview').textContent = highPrev.allowed
    ? `성공 시 +${formatNum(highPrev.gain)}`
    : '선택 불가';

  if (fx.diceLockWinsNeeded > 0) {
    $('cashout-sub').textContent = `🔒 ${fx.diceLockWinsNeeded}회 적중 필요`;
  } else if (s.pot > s.basePot) {
    $('cashout-sub').textContent = `+${formatNum(s.pot - s.basePot)} 저장`;
  } else {
    $('cashout-sub').textContent = '금고 저장';
  }

  // STORE prop & tickets
  const storeBtn = $('prop-store');
  $('ticket-count').textContent = String(s.tickets || 0);
  $('store-ticket-badge').classList.toggle('hidden', isPractice);
  $('store-disabled-tag').classList.toggle('hidden', !isPractice);
  storeBtn.disabled = isPractice || controlsLocked;

  // 3-slot Item Bar (kept in layout even in practice mode with clean disabled cover)
  $('item-bar-disabled-tag').classList.toggle('hidden', !isPractice);
  const usedThisDraw = !isPractice && Boolean(s.itemUsedThisDraw);
  $('item-used-indicator').classList.toggle('hidden', !usedThisDraw);
  $('item-bar-title').classList.toggle('hidden', usedThisDraw);
  const slotsEl = $('item-slots');
  slotsEl.innerHTML = '';
  const inv = isPractice ? [] : s.inventory || [];
  const catalogMap = Object.fromEntries((s.storeItems || []).map((it) => [it.id, it]));

  for (let i = 0; i < (s.maxInventorySlots || 3); i++) {
    const itemId = inv[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    if (itemId && !isPractice) {
      const meta = catalogMap[itemId] || { name: itemId };
      btn.className = 'item-slot filled';
      btn.setAttribute('aria-label', meta.name);
      btn.disabled = controlsLocked || s.itemUsedThisDraw;
      btn.innerHTML = `
        <span class="slot-icon">${getItemSvg(itemId)}</span>
        <span class="slot-name">${escapeHtml(SLOT_SHORT_NAMES[itemId] || meta.name)}</span>
      `;
      btn.addEventListener('click', () => handleUseItem(i));
    } else {
      btn.className = 'item-slot empty';
      btn.disabled = true;
      btn.innerHTML = `<span class="slot-empty-txt">빈 칸</span>`;
    }
    slotsEl.appendChild(btn);
  }

  renderTimerUI();
  if (appState.inStore) {
    renderStoreOverlay();
  }
}

/* =====================================================================
   GAMEPLAY ACTIONS (PREDICT, CASHOUT, STORE, ITEMS)
   ===================================================================== */
function flashOutcomeBanner(type, text) {
  const banner = $('outcome-banner');
  banner.className = `outcome-banner ${type}`;
  banner.textContent = text;
  banner.classList.remove('hidden');
  setTimeout(() => banner.classList.add('hidden'), 900);
}

async function handlePredict(choice) {
  const s = appState.session;
  if (!s || appState.busy || appState.inStore || appState.cutsceneActive || s.status !== 'ACTIVE') return;
  sound.unlock();
  sound.playCardFlip();
  appState.busy = true;
  renderTabletop();

  const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/predict`, {
    method: 'POST',
    body: JSON.stringify({ seq: nextSeq(), choice }),
  });

  appState.busy = false;
  if (!data.ok) {
    handleActionError(data);
    return;
  }

  appState.session = data.session;
  syncLocalClockFromSession(data.session);

  if (data.timedOut || data.session.status === 'FINISHED') {
    handleSessionFinished(data.session);
    return;
  }

  if (data.outcome === 'JOKER') {
    renderTabletop(true);
    await playJokerCutscene(data.joker);
    return;
  }

  const cardEl = $('current-card');
  cardEl.classList.remove('win-flash', 'lose-flash');

  if (data.outcome === 'WIN') {
    sound.playWin(data.isJackpot);
    cardEl.classList.add('win-flash');
    flashOutcomeBanner(
      data.isJackpot ? 'JACKPOT' : 'WIN',
      data.isJackpot ? `JACKPOT! +${formatNum(data.gain)}` : `WIN +${formatNum(data.gain)}`
    );
    renderTabletop(true);
    triggerPotAnimation('WIN');
  } else if (data.outcome === 'PUSH') {
    if (data.blackDicePenaltyLostVault > 0 || (potWasResetOnPush(data))) {
      sound.playLose();
      flashOutcomeBanner('LOSE', 'PUSH · 주사위 실패');
      if (data.blackDicePenaltyLostVault > 0) {
        triggerVaultAnimation(`-${formatNum(data.blackDicePenaltyLostVault)}`, true);
      }
      renderTabletop(true);
      triggerPotAnimation('LOSE');
    } else {
      sound.playPush();
      flashOutcomeBanner('PUSH', data.goldChipCarriedOver ? 'PUSH (칩 이월)' : 'PUSH (유지)');
      renderTabletop(true);
    }
  } else {
    sound.playLose();
    cardEl.classList.add('lose-flash');
    // Section 4.2: ordinary failure -5% (failPenaltyLostVault) or the dice/chip penalty — never both.
    const totalVaultLost =
      (data.blackDicePenaltyLostVault || 0) + (data.goldChipPenaltyLostVault || 0) + (data.failPenaltyLostVault || 0);
    flashOutcomeBanner('LOSE', totalVaultLost > 0 ? `LOSE -${formatNum(totalVaultLost)}` : 'LOSE');
    if (totalVaultLost > 0) {
      triggerVaultAnimation(`-${formatNum(totalVaultLost)}`, true);
    }
    renderTabletop(true);
    triggerPotAnimation('LOSE');
  }
}

function showGameToast(msg) {
  const el = $('game-toast');
  if (!el || !msg) return;
  el.textContent = msg;
  el.classList.remove('hidden');
  if (appState.toastTimer) clearTimeout(appState.toastTimer);
  appState.toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

// Refused/conflicting action: adopt the authoritative session the server sent back (409 CONFLICT
// carries a fresh copy), show why, and re-render. Returns true if the game finished meanwhile.
function handleActionError(data) {
  if (data?.session) {
    appState.session = data.session;
    syncLocalClockFromSession(data.session);
    if (data.session.status === 'FINISHED') {
      handleSessionFinished(data.session);
      return true;
    }
    appState.inStore = Boolean(data.session.timer?.inStore);
    $('store-overlay').classList.toggle('hidden', !appState.inStore);
  }
  if (data?.message) showGameToast(data.message);
  renderTabletop();
  return false;
}

function potWasResetOnPush(data) {
  return data.session?.lastEvent?.blackDicePenaltyLostVault > 0;
}

async function handleCashOut() {
  const s = appState.session;
  if (!s || !s.canCashOut || appState.busy || appState.inStore || appState.cutsceneActive) return;
  sound.unlock();
  appState.busy = true;
  renderTabletop();

  const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/cashout`, {
    method: 'POST',
    body: JSON.stringify({ seq: nextSeq() }),
  });
  appState.busy = false;

  if (!data.ok) {
    handleActionError(data);
    return;
  }

  appState.session = data.session;
  syncLocalClockFromSession(data.session);

  if (data.timedOut || data.session.status === 'FINISHED') {
    handleSessionFinished(data.session);
    return;
  }

  sound.playCashOut();
  triggerVaultAnimation(`+${formatNum(data.banked)}`, false);
  renderTabletop(false);
}

/* =====================================================================
   STORE SHAKE -> ZOOM-IN TRANSITION & SHOPPING
   ===================================================================== */
async function handleOpenStore() {
  const s = appState.session;
  if (!s || s.mode !== 'MAIN' || appState.busy || appState.inStore || appState.cutsceneActive) return;
  sound.unlock();
  sound.playStoreOpen();
  appState.busy = true;

  const storeProp = $('prop-store');
  storeProp.classList.add('store-shaking');

  const reqPromise = api(`/api/sessions/${encodeURIComponent(s.id)}/store/enter`, {
    method: 'POST',
    body: JSON.stringify({ seq: nextSeq() }),
  });

  await new Promise((r) => setTimeout(r, 520));
  const { data } = await reqPromise;
  storeProp.classList.remove('store-shaking');
  appState.busy = false;

  if (!data.ok) {
    handleActionError(data);
    return;
  }

  appState.session = data.session;
  syncLocalClockFromSession(data.session);
  if (data.timedOut || data.session.status === 'FINISHED') {
    handleSessionFinished(data.session);
    return;
  }

  appState.inStore = true;
  $('store-feedback').textContent = '';
  renderStoreOverlay();
  $('store-overlay').classList.remove('hidden');
  renderTabletop();
}

function renderStoreOverlay() {
  const s = appState.session;
  if (!s) return;
  $('store-ticket-count').textContent = String(s.tickets || 0);
  const invLen = (s.inventory || []).length;
  const maxSlots = s.maxInventorySlots || 3;
  $('store-slot-count').textContent = `${invLen}/${maxSlots}`;

  const grid = $('store-grid');
  grid.innerHTML = '';

  const slotsFull = invLen >= maxSlots;
  if (slotsFull && !$('store-feedback').textContent) {
    $('store-feedback').textContent = '슬롯 만석 (1칸 비워야 구매 가능)';
  }

  for (const item of s.storeItems || []) {
    // Disappear once maxPerGame exhausted
    if (item.soldOut) continue;

    const card = document.createElement('div');
    card.className = 'store-card';
    const canBuy = !slotsFull && (s.tickets || 0) >= item.price;

    card.innerHTML = `
      <div class="store-card-top">
        <div class="store-item-svg">${getItemSvg(item.id)}</div>
        <div>
          <div class="store-item-name">${escapeHtml(item.name)}</div>
          <div class="store-item-stock">남은 ${item.remainingStock}/${item.maxPerGame}</div>
        </div>
      </div>
      <div class="store-item-desc">${escapeHtml(item.summary)}</div>
      <div class="store-item-pen">${escapeHtml(item.penalty)}</div>
      <button type="button" class="btn-buy-item" ${canBuy ? '' : 'disabled'}>
        🎟️ ${item.price} 구매
      </button>
    `;

    card.querySelector('.btn-buy-item').addEventListener('click', () => handleBuyItem(item.id));
    grid.appendChild(card);
  }

  if (grid.children.length === 0) {
    grid.innerHTML = `<div style="grid-column:1/-1;text-align:center;padding:22px;color:var(--text-muted)">구매 가능한 모든 아이템을 소진했어요!</div>`;
  }
}

async function handleBuyItem(itemId) {
  const s = appState.session;
  if (!s || appState.busy) return;
  sound.unlock();
  appState.busy = true;
  const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/store/buy`, {
    method: 'POST',
    body: JSON.stringify({ seq: nextSeq(), itemId }),
  });
  appState.busy = false;

  if (!data.ok) {
    if (data.session) {
      if (handleActionError({ session: data.session })) return;
      if (appState.inStore) renderStoreOverlay();
    }
    $('store-feedback').textContent = data.message || '구매할 수 없어요.';
    return;
  }

  appState.session = data.session;
  syncLocalClockFromSession(data.session);
  if (data.timedOut || data.session.status === 'FINISHED') {
    $('store-overlay').classList.add('hidden');
    appState.inStore = false;
    handleSessionFinished(data.session);
    return;
  }

  sound.playBuy();
  $('store-feedback').textContent = `${data.session.lastEvent?.itemName || '아이템'} 구매 완료!`;
  renderStoreOverlay();
  renderTabletop();
}

async function handleExitStore() {
  const s = appState.session;
  if (!s || appState.busy) return;
  sound.unlock();
  appState.busy = true;
  const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/store/exit`, {
    method: 'POST',
    body: JSON.stringify({ seq: nextSeq() }),
  });
  appState.busy = false;
  appState.inStore = false;
  $('store-overlay').classList.add('hidden');

  if (data.ok && data.session) {
    appState.session = data.session;
    syncLocalClockFromSession(data.session);
    if (data.timedOut || data.session.status === 'FINISHED') {
      handleSessionFinished(data.session);
      return;
    }
  }
  renderTabletop();
}

/* =====================================================================
   ITEM CUTSCENES & JOKER CUTSCENE (Timer completely paused during cutscene!)
   ===================================================================== */
async function handleUseItem(slotIndex) {
  const s = appState.session;
  if (!s || appState.busy || appState.inStore || appState.cutsceneActive) return;
  sound.unlock();
  appState.busy = true;
  renderTabletop();

  const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/item/use`, {
    method: 'POST',
    body: JSON.stringify({ seq: nextSeq(), slotIndex }),
  });

  appState.busy = false;
  if (!data.ok) {
    handleActionError(data);
    return;
  }

  appState.session = data.session;
  syncLocalClockFromSession(data.session);
  if (data.timedOut || data.session.status === 'FINISHED') {
    handleSessionFinished(data.session);
    return;
  }

  await playItemCutscene(data.effect);
}

async function playItemCutscene(effect) {
  appState.cutsceneActive = true;
  sound.playItem(effect.itemId, effect);

  const overlay = $('cutscene-overlay');
  const stage = $('cutscene-stage');
  stage.className = 'cutscene-stage';

  let animClass = 'anim-drop';
  let extraBody = '';

  if (effect.itemId === 'dynamite' && effect.exploded) {
    stage.classList.add('explode-stage');
  } else if (effect.itemId === 'black_dice') {
    animClass = 'anim-spin';
  } else if (effect.itemId === 'old_phone') {
    animClass = 'anim-rise';
    extraBody = `<div class="phone-lcd-box">📞 ${effect.offset}번째 일반 카드<br/>${escapeHtml(effect.bandLabel)}</div>`;
  } else if (effect.itemId === 'rusty_coin') {
    animClass = 'anim-flip';
    if (effect.face === 'TAILS') stage.classList.add('rust-tails-stage');
  } else if (effect.itemId === 'lottery') {
    animClass = 'anim-rise';
    extraBody = `<div class="scratch-ticket-box">+${formatNum(effect.reward)}점<div class="scratch-foil"></div></div>`;
  }

  stage.innerHTML = `
    <div class="cutscene-visual ${animClass}">${getItemSvg(effect.itemId, effect)}</div>
    <h3 class="cutscene-title">${escapeHtml(effect.itemName)}</h3>
    ${extraBody}
    <p class="cutscene-desc">${escapeHtml(effect.message)}</p>
    <div class="cutscene-pause-note">⏱️ 연출 중 타이머 완전 정지</div>
  `;

  overlay.classList.remove('hidden');
  renderTabletop();

  const duration = Math.min(2300, Math.max(1200, effect.cutsceneMs || 1800));
  await new Promise((r) => setTimeout(r, duration));

  overlay.classList.add('hidden');
  appState.cutsceneActive = false;

  if (effect.itemId === 'lottery' && effect.reward) {
    triggerVaultAnimation(`+${formatNum(effect.reward)}`, false);
  }

  // Notify server cutscene finished so clock resumes (or finishes immediately if Dynamite hit 0s!)
  const s = appState.session;
  if (s && s.status === 'ACTIVE') {
    const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/cutscene/end`, {
      method: 'POST',
      body: JSON.stringify({ seq: nextSeq() }),
    });
    if (data.ok && data.session) {
      appState.session = data.session;
      syncLocalClockFromSession(data.session);
      if (data.timedOut || data.session.status === 'FINISHED') {
        handleSessionFinished(data.session);
        return;
      }
    }
  }
  renderTabletop();
}

async function playJokerCutscene(joker) {
  appState.cutsceneActive = true;
  sound.playJoker();

  const overlay = $('cutscene-overlay');
  const stage = $('cutscene-stage');
  stage.className = 'cutscene-stage joker-stage';
  stage.innerHTML = `
    <div class="cutscene-visual anim-spin">${getItemSvg('joker')}</div>
    <h3 class="cutscene-title">🃏 조커 함정카드!</h3>
    <p class="cutscene-desc">삐에로 등장! 금고 점수의 90%가 소멸했어요!<br/>(-${formatNum(joker.lostVault)}점 · 판돈/연승 유지)</p>
    <div class="cutscene-pause-note">⏱️ 연출 중 타이머 완전 정지</div>
  `;

  overlay.classList.remove('hidden');
  triggerVaultAnimation(`-${formatNum(joker.lostVault)}`, true);

  await new Promise((r) => setTimeout(r, Math.min(2400, joker.cutsceneMs || 2200)));

  overlay.classList.add('hidden');
  appState.cutsceneActive = false;

  const s = appState.session;
  if (s && s.status === 'ACTIVE') {
    const { data } = await api(`/api/sessions/${encodeURIComponent(s.id)}/cutscene/end`, {
      method: 'POST',
      body: JSON.stringify({ seq: nextSeq() }),
    });
    if (data.ok && data.session) {
      appState.session = data.session;
      syncLocalClockFromSession(data.session);
      if (data.timedOut || data.session.status === 'FINISHED') {
        handleSessionFinished(data.session);
        return;
      }
    }
  }
  renderTabletop();
}

/* =====================================================================
   6.5 RESULT SCREEN (MAIN & PRACTICE — LoL 10-Tier Names)
   ===================================================================== */
function stopLiveClock() {
  if (appState.clockIntervalId) {
    clearInterval(appState.clockIntervalId);
    appState.clockIntervalId = null;
  }
}

function handleSessionFinished(session) {
  stopGameLoops();
  appState.inStore = false;
  appState.cutsceneActive = false;
  $('store-overlay').classList.add('hidden');
  $('cutscene-overlay').classList.add('hidden');
  appState.session = session;
  saveLocalRef();

  const isMain = session.mode === 'MAIN';
  const tierName = session.gradeTier || tierNameOf(session.gradeLevel);
  anchorServerClock(session);
  // Practice result must look completely different from the gold MAIN result (no screenshot confusion).
  $('screen-result').classList.toggle('practice-result', !isMain);
  $('result-plaque').classList.toggle('practice-result', !isMain);
  $('practice-result-banner').classList.toggle('hidden', isMain);
  $('result-mode-badge').textContent = isMain
    ? '본게임 최종 결과'
    : `연습 ${session.practiceIndex}/${session.maxPractice}회차`;
  $('result-confirm-code').textContent = isMain ? session.confirmCode || '----' : '';
  $('result-display-name').textContent = session.displayName;
  $('result-tier-name').textContent = tierName;
  $('result-grade').textContent = `${session.gradeLevel}등급 · ${tierName}`;
  $('result-score').textContent = `${formatNum(session.finalScore)}점`;
  $('result-max-streak').textContent = `${session.maxStreak}연승`;

  $('result-main-footer').classList.toggle('hidden', !isMain);
  $('result-practice-footer').classList.toggle('hidden', isMain);

  showScreen('screen-result');

  stopLiveClock();
  if (isMain) {
    const updateClock = () => {
      // Server-anchored KST time (UTC+9), independent of the phone's clock and timezone settings.
      const ms = serverNowMs();
      if (ms === null) {
        $('live-clock').textContent = '--:--:--.-';
        return;
      }
      const d = new Date(ms + 9 * 60 * 60 * 1000);
      const hh = String(d.getUTCHours()).padStart(2, '0');
      const mm = String(d.getUTCMinutes()).padStart(2, '0');
      const ss = String(d.getUTCSeconds()).padStart(2, '0');
      const ds = Math.floor(d.getUTCMilliseconds() / 100);
      $('live-clock').textContent = `${hh}:${mm}:${ss}.${ds}`;
    };
    updateClock();
    appState.clockIntervalId = setInterval(updateClock, 100);
  }
}

async function returnFromPracticeResult() {
  stopLiveClock();
  const entryId = appState.session?.entryId || appState.entry?.id;
  appState.session = null;
  saveLocalRef();
  if (!entryId) {
    showScreen('screen-first');
    return;
  }
  const { data } = await api(`/api/resume?entryId=${encodeURIComponent(entryId)}`);
  if (data.ok && data.state === 'WAITING' && data.entry) {
    appState.entry = data.entry;
    saveLocalRef();
    renderWaitingScreen();
  } else {
    clearLocalRef();
    showScreen('screen-first');
  }
}

/* =====================================================================
   BOOT & AUTO-RESUME
   ===================================================================== */
function injectStaticSvgs() {
  $('hero-emblem').innerHTML = HERO_EMBLEM_SVG;
  $('safe-svg-wrap').innerHTML = SILVER_SAFE_SVG;
  $('store-svg-wrap').innerHTML = STORE_COTTAGE_SVG;
  ['table-corner-tl', 'table-corner-tr', 'table-corner-bl', 'table-corner-br'].forEach((id) => {
    $(id).innerHTML = ORNATE_CORNER_SVG;
  });
}

function bindEvents() {
  document.addEventListener('pointerdown', () => sound.unlock(), { once: true });

  $('mute-btn').addEventListener('click', () => {
    const muted = sound.toggleMute();
    $('mute-icon').textContent = muted ? '🔇' : '🔊';
  });

  $('btn-first-start').addEventListener('click', () => {
    sound.unlock();
    showEntryError('');
    showScreen('screen-entry');
  });

  $('btn-entry-back').addEventListener('click', () => {
    showScreen('screen-first');
  });

  $('entry-form').addEventListener('submit', submitEntryForm);
  $('btn-start-practice').addEventListener('click', handleStartPractice);
  $('btn-start-main').addEventListener('click', handleStartMainPrompt);
  $('btn-practice-return').addEventListener('click', returnFromPracticeResult);

  $('btn-low').addEventListener('click', () => handlePredict('LOW'));
  $('btn-high').addEventListener('click', () => handlePredict('HIGH'));
  $('btn-cashout').addEventListener('click', handleCashOut);
  $('prop-store').addEventListener('click', handleOpenStore);
  $('btn-store-exit').addEventListener('click', handleExitStore);
}

async function boot() {
  injectStaticSvgs();
  bindEvents();

  const { data: cfgRes } = await api('/api/config');
  if (cfgRes.ok) {
    appState.config = cfgRes.config;
  }
  setupEntryForm();

  // Auto-resume active entry / session / finished main result on reload
  const ref = loadLocalRef();
  if (ref.sessionId || ref.entryId) {
    const qs = new URLSearchParams();
    if (ref.entryId) qs.set('entryId', ref.entryId);
    if (ref.sessionId) qs.set('sessionId', ref.sessionId);
    const { data } = await api(`/api/resume?${qs.toString()}`);
    if (data.ok) {
      if (data.state === 'MAIN_RESULT' && data.session) {
        handleSessionFinished(data.session);
        return;
      }
      if (data.state === 'PRACTICE_RESULT' && data.session) {
        appState.entry = data.entry || null;
        handleSessionFinished(data.session);
        return;
      }
      if (data.state === 'GAME' && data.session) {
        enterGameScreen(data.session, false);
        return;
      }
      if (data.state === 'WAITING' && data.entry) {
        appState.entry = data.entry;
        renderWaitingScreen();
        return;
      }
      if (data.state === 'EXPIRED' || data.state === 'IN_PROGRESS_ELSEWHERE') {
        // IN_PROGRESS_ELSEWHERE: the game is running on the phone that started it; nothing to show here.
        clearLocalRef();
        showScreen('screen-entry');
        showEntryError(data.message);
        return;
      }
    }
  }

  showScreen('screen-first');
}

boot();
