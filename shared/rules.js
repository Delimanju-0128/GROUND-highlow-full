import { DEFAULT_SETTINGS, GAME_CONFIG, GRADE_BOUNDARIES, GRADE_TIERS } from './config.js';

export const SUITS = ['♠', '♥', '♦', '♣'];
export const MIN_RANK = 2;
export const MAX_RANK = 14;

export function rankToLabel(rank) {
  if (rank === 11) return 'J';
  if (rank === 12) return 'Q';
  if (rank === 13) return 'K';
  if (rank === 14) return 'A';
  return String(rank);
}

export function isRedSuit(suit) {
  return suit === '♥' || suit === '♦';
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function round1(value) {
  return Math.round((value + Number.EPSILON) * 10) / 10;
}

export function round5(value) {
  return Math.round((value + Number.EPSILON) / 5) * 5;
}

/**
 * Ordinary prediction-failure vault cut (Section 4.2): newVault = Math.floor(vault * 0.95), never below 0.
 * Integer math avoids float artefacts (e.g. 0.95 * 20 = 18.999...).
 */
export function applyFailVaultCut(vault) {
  const v = Math.max(0, Math.floor(Number(vault) || 0));
  return Math.max(0, Math.floor((v * GAME_CONFIG.failVaultKeepPercent) / 100));
}

/**
 * Streak multiplier M(s):
 * s=0: 1, s=1: 1.5, s=2: 2, s=3: 3, s=4: 5, s=5: 10 (JACKPOT), s>5: 10 + 5*(s-5)
 */
export function multiplierM(streak) {
  if (streak <= 0) return 1;
  if (streak === 1) return 1.5;
  if (streak === 2) return 2;
  if (streak === 3) return 3;
  if (streak === 4) return 5;
  if (streak === 5) return 10;
  return 10 + 5 * (streak - 5);
}

export function isChoiceAllowed(currentRank, choice) {
  if (choice === 'HIGH') return currentRank < MAX_RANK;
  if (choice === 'LOW') return currentRank > MIN_RANK;
  return false;
}

export function predictionProbability(currentRank, choice) {
  if (!isChoiceAllowed(currentRank, choice)) return 0;
  if (choice === 'HIGH') return (MAX_RANK - currentRank) / 12;
  return (currentRank - MIN_RANK) / 12;
}

export function difficultyFactor(currentRank, choice) {
  const p = predictionProbability(currentRank, choice);
  if (p <= 0) return 0;
  return round1(clamp(0.5 / p, 0.5, 3));
}

/**
 * Calculates win pot gain when advancing from `streak` by `steps` (default 1; black dice can be 1..6).
 * If `doubleGain` is true (gold chip), multiplies final gain by 2.
 */
export function calculateWinGain(currentRank, choice, streak, steps = 1, doubleGain = false) {
  const d = difficultyFactor(currentRank, choice);
  if (d <= 0) return 0;
  const deltaM = multiplierM(streak + steps) - multiplierM(streak);
  const baseGain = round5(GAME_CONFIG.basePot * deltaM * d);
  return doubleGain ? baseGain * 2 : baseGain;
}

export function evaluatePrediction(currentRank, nextRank, choice) {
  if (nextRank === currentRank) return 'PUSH';
  if (choice === 'HIGH' && nextRank > currentRank) return 'WIN';
  if (choice === 'LOW' && nextRank < currentRank) return 'WIN';
  return 'LOSE';
}

export function calculateGrade(score) {
  const safeScore = Math.max(0, Math.floor(Number(score) || 0));
  for (const band of GRADE_BOUNDARIES) {
    if (safeScore >= band.min && (band.max === null || safeScore <= band.max)) {
      return band.grade;
    }
  }
  return 1;
}

export function getGradeTierName(grade) {
  return GRADE_TIERS[Number(grade)] || GRADE_TIERS[1];
}

export function formatGradeLabel(grade) {
  const g = Number(grade) || 1;
  return `${g}등급 · ${getGradeTierName(g)}`;
}

/**
 * Validates and formats student entry fields (Section 6.3, 20.1).
 * Default ranges: grade 1~3, class 1~10, number 1~35.
 * student_id: 1-digit grade + 2-digit class + 2-digit number (e.g., 10506)
 * display_name: `${student_id}_${name}` (e.g., 10506_김은주)
 */
export function validateStudentInput({ grade, classNo, studentNo, name }, ranges) {
  const g = Number(grade);
  const c = Number(classNo);
  const n = Number(studentNo);

  const gMin = ranges?.grade_min ?? DEFAULT_SETTINGS.grade_min;
  const gMax = ranges?.grade_max ?? DEFAULT_SETTINGS.grade_max;
  const cMin = ranges?.class_min ?? DEFAULT_SETTINGS.class_min;
  const cMax = ranges?.class_max ?? DEFAULT_SETTINGS.class_max;
  const nMin = ranges?.number_min ?? DEFAULT_SETTINGS.number_min;
  const nMax = ranges?.number_max ?? DEFAULT_SETTINGS.number_max;

  if (!Number.isInteger(g) || g < gMin || g > gMax) {
    return { ok: false, error: `학년은 ${gMin}~${gMax} 사이여야 해요.` };
  }
  if (!Number.isInteger(c) || c < cMin || c > cMax) {
    return { ok: false, error: `반은 ${cMin}~${cMax} 사이여야 해요.` };
  }
  if (!Number.isInteger(n) || n < nMin || n > nMax) {
    return { ok: false, error: `번호는 ${nMin}~${nMax} 사이여야 해요.` };
  }

  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (trimmedName.length < 1 || trimmedName.length > 10) {
    return { ok: false, error: '이름은 1~10글자로 입력해 주세요.' };
  }
  if (!/^[가-힣A-Za-z]{1,10}$/.test(trimmedName)) {
    return { ok: false, error: '이름은 한글 또는 영문만 입력할 수 있어요 (특수문자·공백·이모지 불가).' };
  }

  const studentId = `${g}${String(c).padStart(2, '0')}${String(n).padStart(2, '0')}`;
  const displayName = `${studentId}_${trimmedName}`;
  return {
    ok: true,
    grade: g,
    classNo: c,
    studentNo: n,
    name: trimmedName,
    studentId,
    displayName,
  };
}

export function normalizeEntryCode(code) {
  return typeof code === 'string' ? code.trim() : '';
}

export function verifyEntryCode(submittedCode, expectedCode) {
  const sub = normalizeEntryCode(submittedCode);
  const exp = normalizeEntryCode(expectedCode ?? DEFAULT_SETTINGS.entry_code);
  if (!sub) {
    return { ok: false, code: 'ENTRY_CODE_REQUIRED', error: '담당자에게 안내받은 입장 코드를 입력해 주세요.' };
  }
  // Compare case-insensitively for ASCII letters so mobile keyboard auto-case doesn't frustrate booth guests,
  // while still rejecting any wrong code.
  if (sub.toUpperCase() !== exp.toUpperCase()) {
    return { ok: false, code: 'INVALID_ENTRY_CODE', error: '입장 코드가 올바르지 않아요. 담당자에게 확인해 주세요.' };
  }
  return { ok: true };
}

/**
 * Unbiased cryptographic uniform integer in [min, max] inclusive.
 */
export function cryptoRandomInt(min, max, rng) {
  if (typeof rng === 'function') {
    const val = rng();
    return min + Math.floor(val * (max - min + 1));
  }
  const range = max - min + 1;
  if (range <= 1) return min;
  const maxUint32 = 0xffffffff;
  const limit = maxUint32 - ((maxUint32 + 1) % range);
  const buf = new Uint32Array(1);
  let x;
  do {
    crypto.getRandomValues(buf);
    x = buf[0];
  } while (x > limit);
  return min + (x % range);
}

export function cryptoRandomFloat(rng) {
  if (typeof rng === 'function') return rng();
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return buf[0] / 0x100000000;
}

export function drawUniformCard(rng) {
  const rank = cryptoRandomInt(MIN_RANK, MAX_RANK, rng);
  const suit = SUITS[cryptoRandomInt(0, SUITS.length - 1, rng)];
  return { rank, suit };
}

export function getCardBand(rank) {
  // 낡은 전화기: 높은 구간 (9~A) vs 낮은 구간 (2~8)
  return rank >= 9 ? 'HIGH_BAND' : 'LOW_BAND';
}

/**
 * Excel-safe CSV cell escaping (neutralizes formula injection =, +, -, @, tab, CR).
 */
export function escapeCsvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildUtf8BomCsv(headers, rows) {
  const lines = [headers.map(escapeCsvCell).join(',')];
  for (const row of rows) {
    lines.push(row.map(escapeCsvCell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function generateId(prefix = '') {
  const uuid = typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().replace(/-/g, '')
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  return prefix ? `${prefix}_${uuid.slice(0, 16)}` : uuid.slice(0, 20);
}

/**
 * Short anti-forgery confirmation code shown on BOTH the guest's main result screen and the
 * admin pending-payout row, so staff can match the live phone screen to the right payout.
 * Derived from the session id's random hex part (first 4 chars, fully random), upper-cased.
 */
export function confirmCodeOf(sessionId) {
  if (typeof sessionId !== 'string') return '';
  // Use the FIRST 4 hex chars of the random part ("main_<16 hex>"). The old "last 4" landed on the
  // UUID version nibble, so the code always started with "4" (only 4,096 values) — N-06.
  const sep = sessionId.indexOf('_');
  const random = (sep >= 0 ? sessionId.slice(sep + 1) : sessionId).replace(/[^A-Za-z0-9]/g, '');
  return random.slice(0, 4).toUpperCase();
}
