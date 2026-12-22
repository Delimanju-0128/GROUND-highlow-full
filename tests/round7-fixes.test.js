import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('P6-01: prototype removes hardcoded staff code, unlock button, and openStaffUnlock completely', () => {
  const proto = read('prototype/index.html');
  assert.ok(!proto.includes('PROTO_STAFF_CODE'), 'hardcoded staff code constant must be removed');
  assert.ok(!proto.includes('openStaffUnlock'), 'openStaffUnlock helper must be removed');
  assert.ok(!proto.includes('담당자 해제'), 'blocked modal must not have a staff unlock button');
  assert.ok(!proto.includes('staff-code-input'), 'unlock code input must be removed');

  // Blocked modal must contain only the single [확인] action
  const blockedBlock = proto.match(/openModal\('이미 플레이했어요'[\s\S]*?\)\s*;/);
  assert.ok(blockedBlock, 'blocked modal must exist');
  const actionLabels = [...blockedBlock[0].matchAll(/label:\s*'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(actionLabels, ['확인'], 'blocked modal must only have [확인]');
});

test('P6-01: prototype uses build-versioned localStorage key and keeps result-screen demo reset button', () => {
  const proto = read('prototype/index.html');
  assert.match(proto, /const STUDENTS_KEY = 'ghl_proto_students_final';/, 'build-versioned storage key expected');
  assert.ok(!proto.includes('ground-highlow-proto-students-v1'), 'old unversioned key must be replaced');
  assert.ok(proto.includes('id="btn-proto-new"'), 'staff-side result reset button must remain');
  // Preserve fd6d413 Joker 400-point rule
  assert.match(proto, /const JOKER_MIN_VAULT = 400;/, 'Joker 400-point rule from fd6d413 must remain');
});

test('Button click sound & tactile press feedback wired across player, prototype, and admin without extra UI buttons', () => {
  const audioJs = read('workers/player/public/audio.js');
  const appJs = read('workers/player/public/app.js');
  const stylesCss = read('workers/player/public/styles.css');
  const playerHtml = read('workers/player/public/index.html');
  const proto = read('prototype/index.html');
  const adminJs = read('workers/admin/public/admin.js');
  const adminCss = read('workers/admin/public/admin.css');

  // Player
  assert.match(audioJs, /playClick\s*\(/);
  assert.match(audioJs, /createBiquadFilter/);
  assert.match(audioJs, /bindButtonFeedback\s*\(/);
  assert.match(audioJs, /btn\.disabled/);
  assert.match(audioJs, /navigator\.vibrate/);
  assert.match(appJs, /sound\.bindButtonFeedback\(document\)/);
  assert.match(stylesCss, /\.is-pressed:not\(:disabled\)/);
  // Header stays unchanged (only 1 mute button, no extra buttons added)
  assert.equal((playerHtml.match(/class="mute-btn"/g) || []).length, 1);

  // Prototype
  assert.match(proto, /playClick\s*\(/);
  assert.match(proto, /createBiquadFilter/);
  assert.match(proto, /sfx\.bindButtonFeedback\(document\)/);
  assert.match(proto, /\.is-pressed:not\(:disabled\)/);
  assert.match(proto, /navigator\.vibrate/);

  // Admin
  assert.match(adminJs, /initAdminButtonFeedback\s*\(/);
  assert.match(adminJs, /createBiquadFilter/);
  assert.match(adminCss, /\.is-pressed:not\(:disabled\)/);
});
