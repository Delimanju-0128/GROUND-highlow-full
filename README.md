# GROUND 하이로우 (최신 확정판)

CODRISM 동아리 부스 **GROUND**용 모바일 세로 전용 탑뷰 3D 카지노 하이로우 카드 게임입니다.  
**플레이어 워커(`ground-highlow`)**와 **관리자 워커(`ground-highlow-admin`)**가 완전히 분리되어 하나의 D1(로컬 SQLite) 데이터베이스를 공유합니다.

## 주요 확정 사양 요약

- **모바일 세로 전용(`390×844` 기준)**: 한 손 엄지 조작에 최적화된 블랙·레드·골드 탑뷰 3D 카지노 UI (네온 효과 배제, 버튼 높이 56px 이상)
- **참가비 확인용 입장 고정 코드**: 학번·이름 입력 시 부스 입장용 고정 코드(기본값 `GROUND`, 관리자 [설정] 탭에서 조회·변경 가능) 검증
- **학번 범위 및 표시명**: 기본 학년 `1~3`, 반 `1~10`, 번호 `1~35`, 이름 `1~10자`(한글·영문), 확인 모달(`"1학년 5반 6번 김은주 맞나요?"`), 표시명 `10506_김은주`
- **롤(LoL) 티어 10단계 등급**: `1 아이언` ~ `10 챌린저` (손님 연습/본게임 결과, 관리자 모든 탭·CSV, 단일 HTML 프로토타입 통일 적용)
  - 확정 점수 경계: `0 / 1~199 / 200~349 / 350~599 / 600~899 / 900~1,299 / 1,300~1,699 / 1,700~2,199 / 2,200~2,799 / 2,800+`
  - 기본 지급 코인표(참가비 1코인 기준, 관리자 [설정]에서 변경 가능): `1~3등급 0 / 4등급 1 / 5등급 2 / 6등급 3 / 7등급 5 / 8등급 8 / 9등급 12 / 10등급 20`
- **아이템 8종 · STORE · 조커 함정카드 최신 규칙**: 연습 모드 비활성(`연습 N/5`), 조커 400점 기준 발동·상한 20%·발동 후 2% 고정·전화기 순번 제외, STORE 0.5x 감속 및 빙결 우선 유지, 주사위·금도금 칩·녹슨 동전·다이너마이트·복권 모든 예외/충돌 규칙 완벽 구현

## 구조

- `migrations/0001_init.sql` — D1 / SQLite 스키마 (`entries`, `sessions`, `moves`, `payouts`, `allowances`, `blocked_attempts`, `admin_log`, `settings`)
- `migrations/0002_moves_unique.sql` — `moves(session_id, seq)` UNIQUE 인덱스 (같은 요청이 두 번 와도 카드 기록 1행). 기존 중복 행은 먼저 정리됨
- `migrations/0003_entries_one_waiting.sql` — 학번당 WAITING 입장 1개만 허용하는 부분 UNIQUE 인덱스 (동시 입장 경합 방지). 기존 중복 WAITING은 최신 1개만 남기고 EXPIRED 처리됨. 이미 입장한 학번을 다른 기기에서 입장하면 이름이 같아도 409 `ENTRY_IN_USE`, 관리자 [대기 해제]로만 풀 수 있음
- `migrations/0004_device_binding.sql` — 기기 바인딩(R3-01): 입장 시 서버가 기기 토큰을 발급하고 해시만 `entries.device_hash`/`sessions.device_hash`에 저장. 같은 입장 재사용과 진행 중 게임 이어하기는 그 토큰을 가진 기기만 가능(Q-05). 게임 시작도 그 토큰이 있어야 함: 토큰이 없거나 다르면 403 `DEVICE_MISMATCH`라서 기기에 묶이지 않은 게임은 생기지 않음(K6). 관리자 응답에는 `device_hash`를 내보내지 않음(K3). `blocked_attempts`에 `entry_id`, `holder_display_name`, `holder_created_at`을 남겨 [대기 해제]가 그 입장 하나만 풀고 관리자 화면에 현재 입장자를 보여 줌. 로컬 `applyMigrations`는 `_local_migrations` 표로 파일별 1회만 적용(배포는 `wrangler d1 migrations apply`)

### 동시성 규칙 (2라운드B)
- 모든 게임 동작은 `sessions.last_seq` 기준 CAS(조건부 UPDATE)로 저장돼요. 같은 seq 재전송은 dedupe, 다른 요청이 먼저 저장되면 `409 CONFLICT`(최신 세션 포함)로 응답하고, 기록(`moves`)은 저장이 성공한 뒤에만 남겨요.
- 시간 종료 처리(finalize)도 `last_seq`를 올리는 CAS라서, 종료 직전 경쟁 요청이 FINISHED 세션의 금고를 덮어쓰지 못해요.
- 본게임 진행 중인 학번을 다른 기기에서 다시 입력하면 `409 MAIN_IN_PROGRESS`만 반환해요(세션 정보 없음, 관리자 차단 목록에 기록). 원래 기기는 저장된 세션으로 이어하기가 돼요.
- 손님 결과 화면의 LIVE 시계는 서버 시각(`serverNow`) 기준이고, 결과 화면과 관리자 지급 대기 행에 같은 **확인 코드**(세션 ID 끝 4자리)가 표시돼요.
- 관리자 입장 코드는 영문·숫자 2~20자만 허용해요(6자 이상 권장).
- `shared/` — 핵심 게임 규칙·점수 계산·LoL 티어 등급·상수 (`config.js`, `rules.js`, `db-helpers.js`)
- `workers/player/` — 손님 모바일 앱 (`ground-highlow`, 관리자 라우트·코드·비밀번호 없음)
- `workers/admin/` — 관리자 모바일 앱 (`ground-highlow-admin`, 환경변수 비밀번호·12시간 쿠키·5회 실패 1분 잠금)
- `prototype/index.html` — 서버 없이 즉시 실행 가능한 단일 HTML 모바일 3D 카지노 프로토타입
- `local/` — 로컬 Node 실행기 (`node:sqlite` 기반 D1 호환 어댑터, 별도 빌드 없이 즉시 실행)
- `tests/` — 전체 규칙·아이템·조커·연습모드·입장코드·관리자 자동화 테스트 (`node:test`)

## 로컬 실행 방법 (Node 22.5+ / Node 26 권장)

1. `.dev.vars.example`을 `.dev.vars`로 복사하고 로컬 개발용 `ADMIN_PASSWORD`를 설정합니다 (`.dev.vars`는 `.gitignore` 처리되어 커밋되지 않습니다).
   - 또는 실행 시 환경변수로 직접 주입할 수 있습니다.
2. 데이터베이스 초기화 및 로컬 서버 실행:

```powershell
$env:ADMIN_PASSWORD = "your-local-dev-password"
node local/init-db.js
node local/server.js
```

- 손님 사이트: `http://127.0.0.1:8787`
- 관리자 사이트: `http://127.0.0.1:8788`

## 테스트 실행

```powershell
node --test tests/*.test.js
```
