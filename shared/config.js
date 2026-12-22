// Single source of truth for GROUND 하이로우 latest confirmed server configuration constants.

export const GAME_CONFIG = {
  title: 'GROUND 하이로우',
  booth: 'GROUND',
  club: 'CODRISM',
  basePot: 100,
  mainDurationMs: 30_000,
  readyIntroMs: 1_000,
  readyMaxWaitMs: 3_500,
  networkGraceMs: 500,
  warningThresholdMs: 5_000,
  maxPracticePlays: 5,
  maxInventorySlots: 3,
  storeTimerRate: 0.5,
  ticketsPerDraw: 1,
  // Section 4.2 / 20.2: every ordinary prediction failure also cuts the vault by 5%
  // (remaining = Math.floor(vault * 0.95)). Not applied when a Black Dice / Gold Chip penalty fires that turn.
  failVaultKeepPercent: 95,
};

// Confirmed Joker Trap parameters (Section 4.1, 19.6, 20.2 — main game only)
export const JOKER_CONFIG = {
  minVaultToArm: 400,        // 0% below 400 pts; armed only when vault >= 400
  probStepPerDraw: 0.02,     // +2% per card draw while vault >= 400 (before first trigger)
  maxProb: 0.20,             // Pre-trigger cap at 20%
  postTriggerProb: 0.02,     // Fixed 2% after 1st trigger whenever vault >= 400 (0% if vault < 400)
  vaultWipeRatio: 0.90,      // Wipes 90% of vault: remaining = Math.floor(vault * 0.1)
  cutsceneMs: 2_400,         // Cutscene duration during which 30s timer completely pauses
};

// All 8 Store Items (Section 19 — main game only)
export const ITEMS = {
  ice: {
    id: 'ice',
    name: '얼음',
    price: 10,
    maxPerGame: 1,
    cutsceneMs: 1_800,
    freezeMs: 5_000,
    summary: '5초 동안 타이머를 완전히 멈춥니다 (중첩 시 누적 합산).',
    penalty: '패널티 없음',
  },
  battery: {
    id: 'battery',
    name: '배터리',
    price: 10,
    maxPerGame: 1,
    cutsceneMs: 1_800,
    bonusMs: 10_000,
    summary: '남은 시간을 즉시 +10초 늘립니다 (30초 초과 가능).',
    penalty: '패널티 없음',
  },
  dynamite: {
    id: 'dynamite',
    name: '불붙은 다이너마이트',
    price: 10,
    maxPerGame: 1,
    cutsceneMs: 2_200,
    explodeProb: 0.5,
    explodePenaltyMs: 7_000,
    dudFreezeMs: 7_000,
    summary: '50% 불발 시 7초 정지 / 50% 폭발 시 즉시 -7초.',
    penalty: '폭발로 0초 도달 시 연출 직후 즉시 종료',
  },
  black_dice: {
    id: 'black_dice',
    name: '검은 주사위',
    price: 10,
    maxPerGame: 3,
    cutsceneMs: 2_100,
    lockWinsNeeded: 2,
    failVaultLossRatio: 0.60,
    summary: '1~6 눈금만큼 다음 첫 적중 시 연승 점프 & 구간 판돈 일괄 지급.',
    penalty: '점프 후 2회 적중 전 CASH OUT 잠금 (실패/PUSH 시 판돈 초기화 + 금고 -60%)',
  },
  old_phone: {
    id: 'old_phone',
    name: '낡은 전화기',
    price: 10,
    maxPerGame: 5,
    cutsceneMs: 2_200,
    minOffset: 1,
    maxOffset: 5,
    summary: '앞으로 1~5번째 일반 카드의 구간(낮음 2~8 / 높음 9~A)을 예지합니다.',
    penalty: '패널티 없음 (조커는 순번 제외)',
  },
  gold_chip: {
    id: 'gold_chip',
    name: '금도금 칩',
    price: 10,
    maxPerGame: 1,
    cutsceneMs: 1_700,
    gainMultiplier: 2,
    failVaultLossRatio: 0.50,
    summary: '다음 예측 적중 시 판돈 증가량 2배! (PUSH 시 다음 턴 이월)',
    penalty: '틀리면 판돈 초기화 + 금고 점수 50% 손실',
  },
  rusty_coin: {
    id: 'rusty_coin',
    name: '녹슨 동전',
    price: 10,
    maxPerGame: 1,
    cutsceneMs: 2_100,
    headsProb: 0.40,
    durationMs: 5_000,
    headsWinProb: 0.90,
    tailsWinProb: 0.10,
    summary: '앞면(40%): 5초간 적중률 90% / 뒷면(60%): 5초간 실패율 90%.',
    penalty: '뒷면 시 5초간 실패율 90% (전화기 예약 카드 우선)',
  },
  lottery: {
    id: 'lottery',
    name: '복권',
    price: 40,
    maxPerGame: 1,
    cutsceneMs: 2_500,
    minReward: 300,
    maxReward: 700,
    step: 50,
    summary: '긁어서 300~700점(50점 단위)을 벌칙 없이 즉시 금고에 추가합니다.',
    penalty: '패널티 없음',
  },
};

export const ITEM_ORDER = [
  'ice',
  'battery',
  'dynamite',
  'black_dice',
  'old_phone',
  'gold_chip',
  'rusty_coin',
  'lottery',
];

// Confirmed League of Legends 10-tier grade names (Section 5, 20.1)
export const GRADE_TIERS = {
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

// Grade boundaries (Section 5 — read-only in Admin Settings)
export const GRADE_BOUNDARIES = [
  { grade: 1, tier: GRADE_TIERS[1], min: 0, max: 0, label: '0점' },
  { grade: 2, tier: GRADE_TIERS[2], min: 1, max: 199, label: '1 ~ 199점' },
  { grade: 3, tier: GRADE_TIERS[3], min: 200, max: 349, label: '200 ~ 349점' },
  { grade: 4, tier: GRADE_TIERS[4], min: 350, max: 599, label: '350 ~ 599점' },
  { grade: 5, tier: GRADE_TIERS[5], min: 600, max: 899, label: '600 ~ 899점' },
  { grade: 6, tier: GRADE_TIERS[6], min: 900, max: 1299, label: '900 ~ 1,299점' },
  { grade: 7, tier: GRADE_TIERS[7], min: 1300, max: 1699, label: '1,300 ~ 1,699점' },
  { grade: 8, tier: GRADE_TIERS[8], min: 1700, max: 2199, label: '1,700 ~ 2,199점' },
  { grade: 9, tier: GRADE_TIERS[9], min: 2200, max: 2799, label: '2,200 ~ 2,799점' },
  { grade: 10, tier: GRADE_TIERS[10], min: 2800, max: null, label: '2,800점 이상' },
];

export const DEFAULT_SETTINGS = {
  entry_code: 'GROUND',
  entry_expiry_minutes: 30,
  grade_min: 1,
  grade_max: 3,
  class_min: 1,
  class_max: 10,
  number_min: 1,
  number_max: 35,
  grade_coins: {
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
  },
};

export const ADMIN_AUTH_CONFIG = {
  cookieName: 'ghl_admin_session',
  sessionTtlSeconds: 12 * 60 * 60, // 12 hours
  maxFailedAttempts: 5,
  lockDurationMs: 60 * 1000, // 1 minute
};
