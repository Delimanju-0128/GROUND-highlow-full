# GROUND 하이로우 (최신 확정판)

CODRISM 동아리 부스 **GROUND**용 모바일 세로 전용 탑뷰 3D 카지노 하이로우 카드 게임입니다.  
**플레이어 워커(`ground-highlow`)**와 **관리자 워커(`ground-highlow-admin`)**가 완전히 분리되어 하나의 D1(로컬 SQLite) 데이터베이스를 공유합니다.

## 주요 확정 사양 요약

- **모바일 세로 전용(`390×844` 기준)**: 한 손 엄지 조작에 최적화된 블랙·레드·골드 탑뷰 3D 카지노 UI (네온 효과 배제, 버튼 높이 56px 이상)
- **참가비 확인용 입장 고정 코드**: 학번·이름 입력 시 부스 입장용 고정 코드(기본값 `GROUND`, 관리자 [설정] 탭에서 조회·변경 가능) 검증
- **학번 범위 및 표시명**: 기본 학년 `1~3`, 반 `1~10`, 번호 `1~35`, 이름 `1~10자`(한글·영문), 확인 모달(`"1학년 5반 6번 김은주 맞나요?"`), 표시명 `10506_김은주`
- **롤(LoL) 티어 10단계 등급**: `1 아이언` ~ `10 챌린저` (손님 연습/본게임 결과, 관리자 모든 탭·CSV, 단일 HTML 프로토타입 통일 적용)
- **아이템 8종 · STORE · 조커 함정카드 최신 규칙**: 연습 모드 비활성(`연습 N/5`), 조커 200점 기준 발동·상한 20%·발동 후 2% 고정·전화기 순번 제외, STORE 0.5x 감속 및 빙결 우선 유지, 주사위·금도금 칩·녹슨 동전·다이너마이트·복권 모든 예외/충돌 규칙 완벽 구현

## 구조

- `migrations/0001_init.sql` — D1 / SQLite 스키마 (`entries`, `sessions`, `moves`, `payouts`, `allowances`, `blocked_attempts`, `admin_log`, `settings`)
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
