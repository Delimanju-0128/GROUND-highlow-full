# GROUND 하이로우 (v1.4)

CODRISM 동아리 부스 **GROUND**용 카지노 하이로우 카드 게임입니다.  
**플레이어 워커(`ground-highlow`)**와 **관리자 워커(`ground-highlow-admin`)**가 완전히 분리되어 하나의 D1(로컬 SQLite) 데이터베이스를 공유합니다.

## 구조

- `migrations/0001_init.sql` — D1 / SQLite 스키마 (`entries`, `sessions`, `moves`, `payouts`, `allowances`, `blocked_attempts`, `admin_log`, `settings`)
- `shared/` — 핵심 게임 규칙·점수 계산·등급·상수 (`config.js`, `rules.js`, `db-helpers.js`)
- `workers/player/` — 플레이어 앱 (`ground-highlow`, 관리자 라우트·코드·비밀번호 없음)
- `workers/admin/` — 관리자 앱 (`ground-highlow-admin`, 환경변수 비밀번호·12시간 쿠키·5회 실패 1분 잠금)
- `local/` — 로컬 Node 실행기 (`node:sqlite` 기반 D1 호환 어댑터, 별도 빌드 없이 즉시 실행)
- `tests/` — 전체 규칙·아이템·조커·연습모드·관리자 자동화 테스트 (`node:test`)

## 로컬 실행 방법 (Node 22.5+ / Node 26 권장)

1. `.dev.vars.example`을 `.dev.vars`로 복사하고 로컬 개발용 `ADMIN_PASSWORD`를 설정합니다 (`.dev.vars`는 `.gitignore` 처리되어 커밋되지 않습니다).
   - 또는 실행 시 환경변수로 직접 지정할 수 있습니다.
2. 데이터베이스 초기화 및 로컬 서버 실행:

```powershell
# PowerShell
$env:ADMIN_PASSWORD = "your-local-dev-password"
node local/init-db.js
node local/server.js
```

- 플레이어 사이트: `http://127.0.0.1:8787`
- 관리자 사이트: `http://127.0.0.1:8788`

## 테스트 실행

```powershell
node --test tests/*.test.js
```
