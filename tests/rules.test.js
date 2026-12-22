import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, GRADE_BOUNDARIES, GRADE_TIERS } from '../shared/config.js';
import {
  buildUtf8BomCsv,
  calculateGrade,
  calculateWinGain,
  difficultyFactor,
  evaluatePrediction,
  formatGradeLabel,
  getGradeTierName,
  isChoiceAllowed,
  multiplierM,
  validateStudentInput,
  verifyEntryCode,
} from '../shared/rules.js';

test('multiplierM follows exact confirmed sequence', () => {
  assert.equal(multiplierM(0), 1);
  assert.equal(multiplierM(1), 1.5);
  assert.equal(multiplierM(2), 2);
  assert.equal(multiplierM(3), 3);
  assert.equal(multiplierM(4), 5);
  assert.equal(multiplierM(5), 10);
  assert.equal(multiplierM(6), 15);
  assert.equal(multiplierM(7), 20);
  assert.equal(multiplierM(8), 25);
});

test('impossible predictions are disallowed', () => {
  assert.equal(isChoiceAllowed(14, 'HIGH'), false);
  assert.equal(isChoiceAllowed(14, 'LOW'), true);
  assert.equal(isChoiceAllowed(2, 'LOW'), false);
  assert.equal(isChoiceAllowed(2, 'HIGH'), true);
  assert.equal(isChoiceAllowed(8, 'HIGH'), true);
  assert.equal(isChoiceAllowed(8, 'LOW'), true);
});

test('difficultyFactor and calculateWinGain match confirmed formulas', () => {
  // r=8 HIGH: p = 6/12 = 0.5 -> d = 1.0, s=0->1: deltaM = 0.5 -> gain = 50
  assert.equal(difficultyFactor(8, 'HIGH'), 1.0);
  assert.equal(calculateWinGain(8, 'HIGH', 0), 50);

  // r=2 HIGH: p = 12/12 = 1.0 -> 0.5/1.0 = 0.5 -> gain = round5(100*0.5*0.5) = 25
  assert.equal(difficultyFactor(2, 'HIGH'), 0.5);
  assert.equal(calculateWinGain(2, 'HIGH', 0), 25);

  // r=13 (K) HIGH: p = 1/12 -> 0.5/(1/12)=6 clamped to 3.0 -> gain = 150
  assert.equal(difficultyFactor(13, 'HIGH'), 3.0);
  assert.equal(calculateWinGain(13, 'HIGH', 0), 150);

  // r=7 HIGH: p = 7/12 -> 0.5/(7/12)=0.8571 -> round1 = 0.9 -> s=4->5 (deltaM=5): 100*5*0.9 = 450
  assert.equal(difficultyFactor(7, 'HIGH'), 0.9);
  assert.equal(calculateWinGain(7, 'HIGH', 4), 450);

  // Black dice 6-streak jump from s=0 on r=8 HIGH: M(6)-M(0)=14 -> 1400
  assert.equal(calculateWinGain(8, 'HIGH', 0, 6, false), 1400);
  // With gold chip 2x: 2800
  assert.equal(calculateWinGain(8, 'HIGH', 0, 6, true), 2800);
});

test('evaluatePrediction handles WIN, LOSE, and PUSH', () => {
  assert.equal(evaluatePrediction(8, 8, 'HIGH'), 'PUSH');
  assert.equal(evaluatePrediction(8, 8, 'LOW'), 'PUSH');
  assert.equal(evaluatePrediction(8, 10, 'HIGH'), 'WIN');
  assert.equal(evaluatePrediction(8, 5, 'HIGH'), 'LOSE');
  assert.equal(evaluatePrediction(8, 5, 'LOW'), 'WIN');
  assert.equal(evaluatePrediction(8, 12, 'LOW'), 'LOSE');
});

test('calculateGrade and LoL 10-tier names match all boundaries', () => {
  const expectedTiers = {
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
  assert.deepEqual(GRADE_TIERS, expectedTiers);
  assert.equal(GRADE_BOUNDARIES.length, 10);

  const cases = [
    [0, 1, '아이언'],
    [1, 2, '브론즈'],
    [199, 2, '브론즈'],
    [200, 3, '실버'],
    [349, 3, '실버'],
    [350, 4, '골드'],
    [599, 4, '골드'],
    [600, 5, '플래티넘'],
    [899, 5, '플래티넘'],
    [900, 6, '에메랄드'],
    [1299, 6, '에메랄드'],
    [1300, 7, '다이아몬드'],
    [1699, 7, '다이아몬드'],
    [1700, 8, '마스터'],
    [2199, 8, '마스터'],
    [2200, 9, '그랜드마스터'],
    [2799, 9, '그랜드마스터'],
    [2800, 10, '챌린저'],
    [5500, 10, '챌린저'],
  ];
  for (const [score, expectedGrade, expectedTier] of cases) {
    const g = calculateGrade(score);
    assert.equal(g, expectedGrade, `score ${score} should be grade ${expectedGrade}`);
    assert.equal(getGradeTierName(g), expectedTier);
    assert.equal(formatGradeLabel(g), `${expectedGrade}등급 · ${expectedTier}`);
  }

  assert.deepEqual(DEFAULT_SETTINGS.grade_coins, {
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

  // Verify prototype/index.html GRADE_BANDS stays 100% in sync with shared/config.js GRADE_BOUNDARIES
  const protoPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../prototype/index.html');
  const protoHtml = fs.readFileSync(protoPath, 'utf8');
  const bandMatch = protoHtml.match(/const GRADE_BANDS = \[([\s\S]*?)\];/);
  assert.ok(bandMatch, 'prototype GRADE_BANDS definition must exist');
  const protoBands = [...bandMatch[1].matchAll(/\[(\d+),\s*(\d+),\s*(\d+|Infinity)\]/g)].map((m) => ({
    grade: Number(m[1]),
    min: Number(m[2]),
    max: m[3] === 'Infinity' ? null : Number(m[3]),
  }));
  assert.deepEqual(
    protoBands,
    GRADE_BOUNDARIES.map(({ grade, min, max }) => ({ grade, min, max })),
    'prototype GRADE_BANDS must match shared/config.js GRADE_BOUNDARIES'
  );
});

test('validateStudentInput enforces 1~3 / 1~10 / 1~35 ranges and Korean/English 1~10 names', () => {
  const ok = validateStudentInput({ grade: 1, classNo: 5, studentNo: 6, name: '  김은주  ' });
  assert.equal(ok.ok, true);
  assert.equal(ok.studentId, '10506');
  assert.equal(ok.displayName, '10506_김은주');

  const okMax = validateStudentInput({ grade: 3, classNo: 10, studentNo: 35, name: 'Alice' });
  assert.equal(okMax.ok, true);
  assert.equal(okMax.displayName, '31035_Alice');

  // Out-of-range defaults (class > 10, number > 35, grade > 3) rejected!
  assert.equal(validateStudentInput({ grade: 3, classNo: 11, studentNo: 1, name: '김은주' }).ok, false);
  assert.equal(validateStudentInput({ grade: 3, classNo: 10, studentNo: 36, name: '김은주' }).ok, false);
  assert.equal(validateStudentInput({ grade: 4, classNo: 1, studentNo: 1, name: '김은주' }).ok, false);
  assert.equal(validateStudentInput({ grade: 0, classNo: 1, studentNo: 1, name: '김은주' }).ok, false);

  // Invalid names rejected
  assert.equal(validateStudentInput({ grade: 1, classNo: 1, studentNo: 1, name: '홍길동!' }).ok, false);
  assert.equal(validateStudentInput({ grade: 1, classNo: 1, studentNo: 1, name: '홍😊' }).ok, false);
  assert.equal(validateStudentInput({ grade: 1, classNo: 1, studentNo: 1, name: '홍 12' }).ok, false);
  assert.equal(validateStudentInput({ grade: 1, classNo: 1, studentNo: 1, name: 'ㄱㄴㄷ' }).ok, false);
  assert.equal(validateStudentInput({ grade: 1, classNo: 1, studentNo: 1, name: '가나다라마바사아자차카' }).ok, false);
});

test('verifyEntryCode checks missing, wrong, and matching booth entry codes', () => {
  assert.equal(verifyEntryCode('', 'GROUND').ok, false);
  assert.equal(verifyEntryCode('   ', 'GROUND').code, 'ENTRY_CODE_REQUIRED');
  assert.equal(verifyEntryCode('WRONG', 'GROUND').ok, false);
  assert.equal(verifyEntryCode('WRONG', 'GROUND').code, 'INVALID_ENTRY_CODE');
  assert.equal(verifyEntryCode('GROUND', 'GROUND').ok, true);
  assert.equal(verifyEntryCode(' ground ', 'GROUND').ok, true);
});

test('buildUtf8BomCsv prefixes BOM and neutralizes Excel formula injection', () => {
  const csv = buildUtf8BomCsv(['이름', '메모'], [['=CMD()', '+1+1'], ['-bad', '@sum']]);
  assert.equal(csv.startsWith('\uFEFF'), true);
  assert.match(csv, /'=CMD\(\)/);
  assert.match(csv, /'\+1\+1/);
  assert.match(csv, /'-bad/);
  assert.match(csv, /'@sum/);
});
