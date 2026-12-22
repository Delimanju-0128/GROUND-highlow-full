const $ = (id) => document.getElementById(id);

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

function tierNameOf(grade) {
  return GRADE_TIERS[Number(grade)] || GRADE_TIERS[1];
}

function gradeLabelOf(grade, existingLabel) {
  if (existingLabel) return existingLabel;
  const g = Number(grade) || 1;
  return `${g}등급 · ${tierNameOf(g)}`;
}

function rankLabel(rank) {
  if (rank === 11) return 'J';
  if (rank === 12) return 'Q';
  if (rank === 13) return 'K';
  if (rank === 14) return 'A';
  return rank ? String(rank) : '';
}

const state = {
  authenticated: false,
  activeTab: 'ops',
  refreshTimer: null,
  modalOpen: false,
  undoPayoutId: null,
  undoTimeout: null,
  settingsLoaded: false,
};

function fmtTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('ko-KR');
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({ ok: false, message: '응답 오류' }));
  if (res.status === 401 && !path.includes('/auth/')) {
    showLogin('세션이 만료되었어요. 다시 로그인해 주세요.');
  }
  return { status: res.status, data };
}

function showLogin(errorMsg = '') {
  state.authenticated = false;
  stopAutoRefresh();
  $('view-shell').classList.add('hidden');
  $('view-login').classList.remove('hidden');
  const errEl = $('login-error');
  if (errorMsg) {
    errEl.textContent = errorMsg;
    errEl.classList.remove('hidden');
  } else {
    errEl.classList.add('hidden');
  }
}

function showShell() {
  state.authenticated = true;
  $('view-login').classList.add('hidden');
  $('view-shell').classList.remove('hidden');
  startAutoRefresh();
  refreshCurrentTab();
  loadSettingsTab();
}

function startAutoRefresh() {
  stopAutoRefresh();
  state.refreshTimer = setInterval(() => {
    if (!state.authenticated || state.modalOpen) return;
    if (state.activeTab === 'ops' || state.activeTab === 'records') {
      refreshCurrentTab();
    }
  }, 4000);
}

function stopAutoRefresh() {
  if (state.refreshTimer) {
    clearInterval(state.refreshTimer);
    state.refreshTimer = null;
  }
}

function openModal(title, html) {
  state.modalOpen = true;
  $('modal-title').textContent = title;
  $('modal-content').innerHTML = html;
  $('admin-modal').classList.remove('hidden');
}

function closeModal() {
  state.modalOpen = false;
  $('admin-modal').classList.add('hidden');
}

function showUndoToast(payoutId, displayName) {
  state.undoPayoutId = payoutId;
  $('undo-text').textContent = `${displayName} 지급 완료!`;
  $('undo-toast').classList.remove('hidden');
  if (state.undoTimeout) clearTimeout(state.undoTimeout);
  state.undoTimeout = setTimeout(() => {
    $('undo-toast').classList.add('hidden');
    state.undoPayoutId = null;
  }, 6000);
}

/* =====================================================================
   TAB 1: 진행·지급
   ===================================================================== */
async function loadOpsTab() {
  const { data } = await api('/api/admin/dashboard');
  if (!data.ok) return;

  $('sync-status').textContent = `자동 새로고침 ON · ${fmtTime(data.serverNow)}`;
  if (data.entryCode) {
    $('ops-entry-code').textContent = data.entryCode;
  }

  // Live sessions + Waiting room guests
  const live = data.liveSessions || [];
  const waiting = data.waitingEntries || [];
  $('live-count').textContent = String(live.length + waiting.length);
  const liveEl = $('live-list');
  if (live.length === 0 && waiting.length === 0) {
    liveEl.innerHTML = `<div class="empty-msg">현재 진행 중이거나 대기 중인 참가자가 없어요.</div>`;
  } else {
    const liveHtml = live
      .map(
        (s) => `
      <div class="item-row">
        <div class="row-main">
          <div class="row-title">
            <span class="pill ${s.mode === 'MAIN' ? 'main' : 'practice'}">${s.mode === 'MAIN' ? '본게임 중' : `연습 중 (${s.practiceIndex || 1}/5)`}</span>
            ${escapeHtml(s.displayName)}
          </div>
          <div class="row-meta">금고 ${fmtNum(s.vault)} · 판돈 ${fmtNum(s.pot)} · 연승 ${s.streak} · 남은 ${Math.ceil(s.remainingMs / 1000)}초</div>
        </div>
      </div>`
      )
      .join('');

    const waitingHtml = waiting
      .map(
        (w) => `
      <div class="item-row">
        <div class="row-main">
          <div class="row-title">
            <span class="pill waiting">대기실 (연습 ${w.practiceUsed}/${w.maxPractice})</span>
            ${escapeHtml(w.displayName)}
          </div>
          <div class="row-meta">입장 ${fmtTime(w.createdAt)} · 만료 ${fmtTime(w.expiresAt)}</div>
        </div>
      </div>`
      )
      .join('');

    liveEl.innerHTML = liveHtml + waitingHtml;
  }

  // Blocked attempts
  const blocked = data.blockedAttempts || [];
  $('blocked-count').textContent = String(blocked.length);
  const blockedEl = $('blocked-list');
  if (blocked.length === 0) {
    blockedEl.innerHTML = `<div class="empty-msg">차단된 재시도 기록이 없어요.</div>`;
  } else {
    blockedEl.innerHTML = '';
    const REASON_LABELS = {
      ALREADY_PLAYED: '본게임 재도전 시도',
      MAIN_IN_PROGRESS: '⚠️ 본게임 진행 중인 학번으로 다른 기기 입장 시도',
      DUPLICATE_ENTRY: '⚠️ 이미 입장한 학번을 다른 기기에서 입장 시도 (기존 입장 유지)',
    };
    for (const b of blocked) {
      const row = document.createElement('div');
      row.className = 'item-row';
      const canAllow = !b.reason || b.reason === 'ALREADY_PLAYED';
      const canRelease = b.reason === 'DUPLICATE_ENTRY';
      // R3-03: for a held entry show WHO holds it (name + entry time) next to who is asking, so staff can
      // check the guest in front of them before releasing someone else's entry.
      const holderHtml =
        canRelease && b.holder_display_name
          ? `<div class="row-meta holder-line">현재 입장: <strong>${escapeHtml(b.holder_display_name)}</strong> · 입장 ${fmtTime(b.holder_created_at)}</div>`
          : '';
      row.innerHTML = `
        <div class="row-main">
          <div class="row-title">${canRelease ? '요청: ' : ''}${escapeHtml(b.display_name)}</div>
          <div class="row-meta">학번 ${escapeHtml(b.student_id)} · ${fmtTime(b.created_at)}</div>
          ${holderHtml}
          <div class="row-meta">${escapeHtml(REASON_LABELS[b.reason] || b.reason || '')}</div>
        </div>
        <div class="row-actions">
          ${canRelease ? '<button class="btn-sm warn" type="button" data-act="release">대기 해제</button>' : ''}
          <button class="btn-sm ${canAllow ? 'ok' : ''}" type="button" data-act="main">${canAllow ? '1회 더 허용' : '확인'}</button>
        </div>
      `;
      row.querySelectorAll('button').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const act = btn.dataset.act;
          if (act === 'release') {
            openReleaseConfirmModal(b, row);
            return;
          }
          // Disable every button in the row at once so a double tap can't send two requests.
          row.querySelectorAll('button').forEach((x) => (x.disabled = true));
          const url = canAllow
            ? `/api/admin/blocked/${encodeURIComponent(b.student_id)}/allow`
            : `/api/admin/blocked-attempts/${encodeURIComponent(b.id)}/dismiss`;
          const { data } = await api(url, { method: 'POST' });
          showOpsNotice(data);
          loadOpsTab();
        });
      });
      blockedEl.appendChild(row);
    }
  }

  // Pending payouts
  const pending = data.pendingPayouts || [];
  $('pending-count').textContent = String(pending.length);
  const pendingEl = $('pending-list');
  if (pending.length === 0) {
    pendingEl.innerHTML = `<div class="empty-msg">지급 대기 항목이 없어요.</div>`;
  } else {
    pendingEl.innerHTML = '';
    for (const p of pending) {
      const gLabel = gradeLabelOf(p.grade_level, p.grade_label);
      const row = document.createElement('div');
      row.className = 'item-row';
      row.innerHTML = `
        <div class="row-main">
          <div class="row-title">
            ${escapeHtml(p.display_name)}
            <span class="pill pending">${escapeHtml(gLabel)}</span>
          </div>
          <div class="row-meta">점수 ${fmtNum(p.final_score)}점 · 지급 코인 <strong>${fmtNum(p.coins)}개</strong> · ${fmtTime(p.created_at)}</div>
          <div class="confirm-code-chip" title="손님 결과 화면의 확인 코드와 같은지 확인하세요">확인 코드 <strong>${escapeHtml(p.confirm_code || '-')}</strong></div>
        </div>
        <button class="btn-pay" type="button">지급</button>
      `;
      row.querySelector('button').addEventListener('click', async (ev) => {
        ev.currentTarget.disabled = true;
        const res = await api(`/api/admin/payouts/${encodeURIComponent(p.id)}/pay`, { method: 'POST' });
        if (res.data.ok) {
          showUndoToast(p.id, p.display_name);
        }
        // Either way refresh: a 409 means another staff member already changed this payout.
        loadOpsTab();
      });
      pendingEl.appendChild(row);
    }
  }

  // Paid payouts
  const paid = data.paidPayouts || [];
  $('paid-count').textContent = String(paid.length);
  const paidEl = $('paid-list');
  if (paid.length === 0) {
    paidEl.innerHTML = `<div class="empty-msg">지급 완료 항목이 없어요.</div>`;
  } else {
    paidEl.innerHTML = '';
    for (const p of paid) {
      const gLabel = gradeLabelOf(p.grade_level, p.grade_label);
      const row = document.createElement('div');
      row.className = 'item-row';
      row.innerHTML = `
        <div class="row-main">
          <div class="row-title">
            ${escapeHtml(p.display_name)}
            <span class="pill paid">${escapeHtml(gLabel)} · ${p.coins}코인</span>
          </div>
          <div class="row-meta">점수 ${fmtNum(p.final_score)}점 · 지급 ${fmtTime(p.paid_at)}</div>
        </div>
        <button class="btn-sm danger-outline" type="button">지급 취소</button>
      `;
      row.querySelector('button').addEventListener('click', () => openCancelPayoutModal(p));
      paidEl.appendChild(row);
    }
  }

  // Cancelled payouts
  const cancelled = data.cancelledPayouts || [];
  const cancelSec = $('cancelled-section');
  $('cancelled-count').textContent = String(cancelled.length);
  cancelSec.classList.toggle('hidden', cancelled.length === 0);
  if (cancelled.length > 0) {
    $('cancelled-list').innerHTML = cancelled
      .map(
        (c) => `
      <div class="item-row">
        <div class="row-main">
          <div class="row-title">
            ${escapeHtml(c.display_name)}
            <span class="pill cancelled">${escapeHtml(gradeLabelOf(c.grade_level, c.grade_label))} · 취소</span>
          </div>
          <div class="row-meta">사유: ${escapeHtml(c.cancel_reason || '-')} · ${fmtTime(c.cancelled_at)}</div>
        </div>
      </div>`
      )
      .join('');
  }
}

// Shows the server's answer to a staff action (e.g. NOT_NEEDED, NOTHING_TO_RELEASE) instead of dropping it.
function showOpsNotice(data) {
  const el = $('ops-notice');
  if (!el) return;
  if (!data || data.ok) {
    el.classList.add('hidden');
    return;
  }
  el.textContent = data.message || '처리하지 못했어요. 새로고침해 주세요.';
  el.classList.remove('hidden');
  clearTimeout(state.opsNoticeTimer);
  state.opsNoticeTimer = setTimeout(() => el.classList.add('hidden'), 8000);
}

// R3-03: releasing someone's held entry is a deliberate two-step action that names the current holder.
function openReleaseConfirmModal(b, row) {
  const holder = b.holder_display_name || '(기록 없음)';
  openModal(
    '대기 해제 확인',
    `
      <p style="margin-top:0">현재 입장: <strong>${escapeHtml(holder)}</strong>${b.holder_created_at ? ` (입장 ${fmtTime(b.holder_created_at)})` : ''}</p>
      <p>요청: <strong>${escapeHtml(b.display_name)}</strong> (${fmtTime(b.created_at)})</p>
      <p class="release-warn">앞에 있는 학생이 <strong>${escapeHtml(holder)}</strong> 본인이 맞는지 확인했나요? 해제하면 그 입장은 바로 끝나요.</p>
      <div id="release-err" class="error-banner hidden" style="margin-top:8px"></div>
      <div style="display:flex;gap:8px;margin-top:14px">
        <button id="btn-release-confirm" class="btn-danger" type="button">본인 확인함 · 대기 해제</button>
      </div>
    `
  );
  const btn = $('btn-release-confirm');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    row.querySelectorAll('button').forEach((x) => (x.disabled = true));
    const { data } = await api(`/api/admin/blocked-attempts/${encodeURIComponent(b.id)}/release`, { method: 'POST' });
    if (!data.ok) {
      $('release-err').textContent = data.message || '해제하지 못했어요.';
      $('release-err').classList.remove('hidden');
      loadOpsTab();
      return;
    }
    closeModal();
    loadOpsTab();
  });
}

function openCancelPayoutModal(payout) {
  const gLabel = gradeLabelOf(payout.grade_level, payout.grade_label);
  openModal(
    '지급 취소 (사유 필수)',
    `
      <p style="margin-top:0">${escapeHtml(payout.display_name)} (${escapeHtml(gLabel)} / ${payout.coins}코인)의 지급을 취소할까요?</p>
      <input id="cancel-reason-input" class="input-field" type="text" placeholder="취소 사유를 반드시 입력해 주세요" />
      <div id="cancel-err" class="error-banner hidden" style="margin-top:8px"></div>
      <div style="display:flex;gap:8px;margin-top:14px">
        <button id="btn-cancel-confirm" class="btn-danger" type="button">지급 취소 확정</button>
      </div>
    `
  );
  $('btn-cancel-confirm').addEventListener('click', async () => {
    const reason = ($('cancel-reason-input').value || '').trim();
    if (!reason) {
      $('cancel-err').textContent = '취소 사유를 반드시 입력해 주세요.';
      $('cancel-err').classList.remove('hidden');
      return;
    }
    const { data } = await api(`/api/admin/payouts/${encodeURIComponent(payout.id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    });
    if (!data.ok) {
      $('cancel-err').textContent = data.message || '취소 실패';
      $('cancel-err').classList.remove('hidden');
      return;
    }
    closeModal();
    loadOpsTab();
  });
}

/* =====================================================================
   TAB 2: 기록
   ===================================================================== */
async function loadRecordsTab() {
  const qs = new URLSearchParams({
    q: $('rec-search').value || '',
    mode: $('rec-mode').value || 'ALL',
    payoutStatus: $('rec-payout').value || 'ALL',
  });
  const { data } = await api(`/api/admin/records?${qs.toString()}`);
  if (!data.ok) return;

  const sessions = data.sessions || [];
  const recEl = $('records-list');
  if (sessions.length === 0) {
    recEl.innerHTML = `<div class="empty-msg">검색 결과가 없어요.</div>`;
  } else {
    recEl.innerHTML = '';
    const statusMap = { PENDING: '지급 대기', PAID: '지급 완료', CANCELLED: '지급 취소' };
    for (const s of sessions) {
      const gLabel = gradeLabelOf(s.grade_level, s.grade_label);
      const row = document.createElement('div');
      row.className = 'item-row clickable';
      const payBadge = s.payout_status
        ? `<span class="pill ${s.payout_status.toLowerCase()}">${statusMap[s.payout_status] || s.payout_status}</span>`
        : '';
      row.innerHTML = `
        <div class="row-main">
          <div class="row-title">
            <span class="pill ${s.mode === 'MAIN' ? 'main' : 'practice'}">${s.mode === 'MAIN' ? '본게임' : `연습 ${s.practice_index || ''}/5`}</span>
            ${escapeHtml(s.display_name)}
            ${payBadge}
          </div>
          <div class="row-meta">점수 ${fmtNum(s.final_score)}점 (<strong>${escapeHtml(gLabel)}</strong>) · 최대연승 ${s.max_streak} · 뽑기 ${s.draw_count} · ${fmtTime(s.created_at)}</div>
        </div>
        <span style="color:var(--muted);font-size:18px">›</span>
      `;
      row.addEventListener('click', () => openSessionDetailModal(s.id));
      recEl.appendChild(row);
    }
  }

  const logs = data.adminLogs || [];
  $('logs-count').textContent = String(logs.length);
  const logsEl = $('admin-logs-list');
  if (logs.length === 0) {
    logsEl.innerHTML = `<div class="empty-msg">관리자 로그가 없어요.</div>`;
  } else {
    logsEl.innerHTML = logs
      .map(
        (l) => `
      <div class="item-row">
        <div class="row-main">
          <div class="row-title">${escapeHtml(l.action)} ${l.target_id ? `<span class="row-meta">(${escapeHtml(l.target_id)})</span>` : ''}</div>
          <div class="row-meta">${fmtTime(l.created_at)} ${l.details_json ? `· ${escapeHtml(l.details_json)}` : ''}</div>
        </div>
      </div>`
      )
      .join('');
  }
}

async function openSessionDetailModal(sessionId) {
  const { data } = await api(`/api/admin/sessions/${encodeURIComponent(sessionId)}`);
  if (!data.ok) return;
  const s = data.session;
  const moves = data.moves || [];
  const gLabel = gradeLabelOf(s.grade_level, s.grade_label);

  const movesHtml =
    moves.length === 0
      ? '<div class="empty-msg">기록된 액션이 없어요.</div>'
      : moves
          .map(
            (m) => `
        <div class="move-log-item">
          <div><strong>#${m.seq} ${escapeHtml(m.move_type)}</strong> ${m.choice ? `[${escapeHtml(m.choice)}]` : ''} → <strong>${escapeHtml(m.outcome || '')}</strong></div>
          <div class="row-meta">
            ${m.prev_rank ? `카드 ${rankLabel(m.prev_rank)}${m.prev_suit || ''} → ${rankLabel(m.next_rank)}${m.next_suit || ''} · ` : m.next_rank ? `시작 카드 ${rankLabel(m.next_rank)}${m.next_suit || ''} · ` : ''}
            판돈 ${m.pot_before ?? '-'}→${m.pot_after ?? '-'} · 금고 ${m.vault_before ?? '-'}→${m.vault_after ?? '-'}
            ${m.tickets_delta ? ` · 티켓 ${m.tickets_delta > 0 ? '+' : ''}${m.tickets_delta}` : ''}
          </div>
          ${m.details_json ? `<div class="row-meta">${escapeHtml(m.details_json)}</div>` : ''}
        </div>`
          )
          .join('');

  openModal(
    `${s.display_name} 판 상세`,
    `
      <div style="margin-bottom:12px;font-size:14px">
        <div>모드: <strong>${s.mode === 'MAIN' ? '본게임' : `연습 ${s.practice_index || ''}/5`}</strong> (${s.status})</div>
        <div>최종 점수: <strong>${fmtNum(s.final_score)}점</strong> · <strong>${escapeHtml(gLabel)}</strong> · 최대 연승 ${s.max_streak}</div>
        <div>카드 뽑기 ${s.draw_count}회 · 잔여 티켓 ${s.tickets} · 조커 발동 ${s.state?.jokerTriggers || 0}회</div>
        ${s.payout_coins !== null && s.payout_coins !== undefined ? `<div>지급 코인: <strong>${s.payout_coins}개</strong> (${s.payout_status || '-'})</div>` : ''}
        ${s.cancel_reason ? `<div style="color:#ffaba5">취소 사유: ${escapeHtml(s.cancel_reason)}</div>` : ''}
      </div>
      <h4 style="margin:8px 0;color:var(--gold)">전체 카드 · 판돈 · 아이템 · 조커 로그 (${moves.length})</h4>
      ${movesHtml}
    `
  );
}

/* =====================================================================
   TAB 3: 설정
   ===================================================================== */
async function loadSettingsTab() {
  const { data } = await api('/api/admin/settings');
  if (!data.ok) return;
  const s = data.settings;

  $('set-entry-code').value = s.entry_code || 'GROUND';
  $('ops-entry-code').textContent = s.entry_code || 'GROUND';

  const coinsGrid = $('grade-coins-grid');
  coinsGrid.innerHTML = '';
  for (let g = 1; g <= 10; g++) {
    const tier = tierNameOf(g);
    const div = document.createElement('div');
    div.className = 'coin-item';
    div.innerHTML = `
      <span class="coin-item-label">${g}등급 · <span class="coin-item-tier">${escapeHtml(tier)}</span></span>
      <input type="number" min="0" max="1000" data-grade="${g}" value="${s.grade_coins?.[g] ?? 0}" aria-label="${g}등급 ${tier} 지급 코인" />
    `;
    coinsGrid.appendChild(div);
  }

  $('grade-bounds-body').innerHTML = (data.gradeBoundaries || [])
    .map(
      (b) =>
        `<tr><td><strong>${b.grade}등급 · ${escapeHtml(b.tier || tierNameOf(b.grade))}</strong></td><td>${escapeHtml(b.label)}</td></tr>`
    )
    .join('');

  $('set-expiry').value = s.entry_expiry_minutes;
  $('set-grade-min').value = s.grade_min;
  $('set-grade-max').value = s.grade_max;
  $('set-class-min').value = s.class_min;
  $('set-class-max').value = s.class_max;
  $('set-num-min').value = s.number_min;
  $('set-num-max').value = s.number_max;
  state.settingsLoaded = true;
}

async function saveSettings(e) {
  e.preventDefault();
  const grade_coins = {};
  $('grade-coins-grid')
    .querySelectorAll('input[data-grade]')
    .forEach((inp) => {
      grade_coins[inp.dataset.grade] = Number(inp.value);
    });

  const payload = {
    entry_code: ($('set-entry-code').value || '').trim(),
    grade_coins,
    entry_expiry_minutes: Number($('set-expiry').value),
    grade_min: Number($('set-grade-min').value),
    grade_max: Number($('set-grade-max').value),
    class_min: Number($('set-class-min').value),
    class_max: Number($('set-class-max').value),
    number_min: Number($('set-num-min').value),
    number_max: Number($('set-num-max').value),
  };

  const { data } = await api('/api/admin/settings', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });

  const msgEl = $('settings-msg');
  if (data.ok) {
    $('ops-entry-code').textContent = data.settings.entry_code;
    msgEl.className = 'info-banner';
    msgEl.textContent = '설정이 저장되었어요.';
  } else {
    msgEl.className = 'error-banner';
    msgEl.textContent = data.message || '저장 실패';
  }
  msgEl.classList.remove('hidden');
  setTimeout(() => msgEl.classList.add('hidden'), 3000);
}

function triggerCsvDownload(csvText, filename) {
  const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function openResetModal() {
  openModal(
    '전체 데이터 초기화 확인',
    `
      <p style="margin-top:0;color:#ffccc7">
        초기화를 실행하면 현재 기록이 UTF-8 BOM CSV로 자동 다운로드된 뒤 모든 입장·세션·지급·차단 데이터가 삭제됩니다.
      </p>
      <input id="reset-pw-input" class="input-field" type="password" placeholder="관리자 비밀번호 재입력" />
      <div id="reset-err" class="error-banner hidden" style="margin-top:8px"></div>
      <div style="margin-top:14px">
        <button id="btn-reset-confirm" class="btn-danger" type="button">CSV 백업 후 초기화 실행</button>
      </div>
    `
  );

  $('btn-reset-confirm').addEventListener('click', async () => {
    const password = $('reset-pw-input').value;
    const { data } = await api('/api/admin/reset', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    if (!data.ok) {
      $('reset-err').textContent = data.message || '초기화 실패';
      $('reset-err').classList.remove('hidden');
      return;
    }
    if (data.backupCsv) {
      triggerCsvDownload(data.backupCsv, data.filename || 'ground-highlow-backup.csv');
    }
    closeModal();
    refreshCurrentTab();
  });
}

/* =====================================================================
   NAVIGATION & BOOT
   ===================================================================== */
function switchTab(tab) {
  state.activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tab}`);
  });
  refreshCurrentTab();
}

function refreshCurrentTab() {
  if (state.activeTab === 'ops') loadOpsTab();
  else if (state.activeTab === 'records') loadRecordsTab();
  else if (state.activeTab === 'settings') loadSettingsTab();
}

function initAdminButtonFeedback() {
  let ctx = null;
  let clickNoiseBuf = null;
  let lastPointerClickAt = 0;
  const pressTimers = new WeakMap();

  const unlock = () => {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      if (!ctx) ctx = new AudioCtx();
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        const p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      }
    } catch {
      // ignore audio restrictions
    }
  };

  const playClick = () => {
    try {
      unlock();
      if (!ctx || ctx.state === 'closed') return;
      const now = ctx.currentTime;
      if (!clickNoiseBuf || clickNoiseBuf.sampleRate !== ctx.sampleRate) {
        const len = Math.max(1, Math.floor(ctx.sampleRate * 0.022));
        clickNoiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
        const data = clickNoiseBuf.getChannelData(0);
        for (let i = 0; i < len; i++) {
          const d = 1 - i / len;
          data[i] = (Math.random() * 2 - 1) * d * d;
        }
      }
      const src = ctx.createBufferSource();
      src.buffer = clickNoiseBuf;
      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(2400, now);
      filter.Q.setValueAtTime(1.8, now);
      const nGain = ctx.createGain();
      nGain.gain.setValueAtTime(0.11, now);
      nGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.018);
      src.connect(filter);
      filter.connect(nGain);
      nGain.connect(ctx.destination);
      src.start(now);
      src.stop(now + 0.022);

      const osc = ctx.createOscillator();
      const oGain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1500, now);
      osc.frequency.exponentialRampToValueAtTime(420, now + 0.018);
      oGain.gain.setValueAtTime(0.08, now);
      oGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);
      osc.connect(oGain);
      oGain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.024);
    } catch {
      // ignore in headless or blocked audio environments
    }
  };

  const findActiveButton = (target) => {
    const btn = target && typeof target.closest === 'function' ? target.closest('button') : null;
    if (!btn || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return null;
    try {
      if (typeof btn.matches === 'function' && btn.matches(':disabled')) return null;
    } catch {
      // ignore
    }
    return btn;
  };

  const clearPressed = (btn) => {
    if (!btn) return;
    const t = pressTimers.get(btn);
    if (t) clearTimeout(t);
    pressTimers.delete(btn);
    btn.classList.remove('is-pressed');
  };

  const trigger = (btn) => {
    btn.classList.add('is-pressed');
    const prev = pressTimers.get(btn);
    if (prev) clearTimeout(prev);
    pressTimers.set(
      btn,
      setTimeout(() => {
        btn.classList.remove('is-pressed');
        pressTimers.delete(btn);
      }, 120)
    );
    playClick();
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        navigator.vibrate(10);
      }
    } catch {
      // ignore
    }
  };

  document.addEventListener('touchstart', unlock, { passive: true, capture: true });
  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      unlock();
      const btn = findActiveButton(e.target);
      if (!btn) return;
      lastPointerClickAt = performance.now();
      trigger(btn);
    },
    { passive: true, capture: true }
  );
  const release = (e) => {
    const btn = e.target && typeof e.target.closest === 'function' ? e.target.closest('button.is-pressed') : null;
    if (btn) clearPressed(btn);
  };
  document.addEventListener('pointerup', release, { passive: true, capture: true });
  document.addEventListener('pointercancel', release, { passive: true, capture: true });
  document.addEventListener(
    'click',
    (e) => {
      unlock();
      const btn = findActiveButton(e.target);
      if (!btn) return;
      if (performance.now() - lastPointerClickAt < 180) return;
      trigger(btn);
    },
    { capture: true }
  );
}

function bindEvents() {
  initAdminButtonFeedback();
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = $('login-password').value;
    const { data } = await api('/api/admin/auth/login', {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    if (!data.ok) {
      $('login-error').textContent = data.message || '로그인 실패';
      $('login-error').classList.remove('hidden');
      return;
    }
    $('login-password').value = '';
    showShell();
  });

  $('btn-logout').addEventListener('click', async () => {
    await api('/api/admin/auth/logout', { method: 'POST' });
    showLogin();
  });

  $('btn-manual-refresh').addEventListener('click', refreshCurrentTab);

  $('btn-jump-code-setting').addEventListener('click', () => {
    switchTab('settings');
    setTimeout(() => $('set-entry-code')?.focus(), 80);
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('btn-undo-payout').addEventListener('click', async () => {
    if (!state.undoPayoutId) return;
    const id = state.undoPayoutId;
    $('undo-toast').classList.add('hidden');
    state.undoPayoutId = null;
    await api(`/api/admin/payouts/${encodeURIComponent(id)}/undo`, { method: 'POST' });
    loadOpsTab();
  });

  $('btn-export-csv').addEventListener('click', () => {
    window.location.href = '/api/admin/export.csv';
  });

  $('rec-search').addEventListener('input', loadRecordsTab);
  $('rec-mode').addEventListener('change', loadRecordsTab);
  $('rec-payout').addEventListener('change', loadRecordsTab);

  $('settings-form').addEventListener('submit', saveSettings);
  $('btn-open-reset').addEventListener('click', openResetModal);
  $('btn-modal-close').addEventListener('click', closeModal);
  $('admin-modal').addEventListener('click', (e) => {
    if (e.target === $('admin-modal')) closeModal();
  });
}

async function boot() {
  bindEvents();
  const { data } = await api('/api/admin/auth/status');
  if (data.ok && data.authenticated) {
    showShell();
  } else {
    showLogin(data.locked ? `로그인 잠금 중 (${Math.ceil((data.remainingLockMs || 0) / 1000)}초 남음)` : '');
  }
}

boot();
