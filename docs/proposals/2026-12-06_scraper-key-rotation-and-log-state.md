# 수집 서버 API 키 교체 절차 · place-collect.log 상태 파일 전환 — 제안 (2026-12-06)

실행하지 않음. 승인 후 별도 진행. **키 값은 이 문서·채팅·커밋·보고서 어디에도 쓰지 않는다.**

## 1. 왜

2026-12-05 밤, 로그 경로 확인 중 서버 `/root/.pm2/dump.pm2`를 통째로 grep해 `SCRAPER_API_KEY` 값이 Claude 세션 도구 출력에 한 번 찍혔다.
(이후 규칙: 비밀이 있을 수 있는 설정 파일은 키 이름만 보거나 값을 가려서 읽는다.)

## 2. 이 키를 쓰는 곳

| 쪽 | 변수 | 용도 |
|---|---|---|
| 서버 `scraper/src/server.js` | `SCRAPER_API_KEY` | 들어오는 요청의 `Authorization: Bearer …` 검사(키 1개만 비교) |
| 서버 크론 스크립트(`collectPlace.mjs` 등) | `SCRAPER_API_KEY` | 같은 서버 :8080 호출. 매 실행 `.env`를 새로 읽음 |
| Vercel `api/place-search.js`, `api/_lib/blogSearch.js`, `api/suggest-keywords.js`, `api/db.js` | `KOREAN_SCRAPER_KEY` | Vercel → 서버 호출 |

주의: 서버 pm2는 매일 05:50 `pm2 restart blog-rank-scraper`(`--update-env` 없음)로 재시작한다 → **pm2에 저장된 옛 환경을 그대로 쓴다.** `.env`만 바꾸면 서버 프로세스에는 반영되지 않는다. 반영은 `.env`를 읽은 셸에서 `pm2 restart … --update-env` 후 `pm2 save`.

## 3. 키가 남아 있는 위치 점검 결과 (2026-12-06 02:0x, 값은 변수에 담아 개수·경로만 출력)

| 위치 | 결과 |
|---|---|
| 서버 `/opt/blog-rank/scraper/.env` | 있음(정상 보관 위치) |
| 서버 `/root/.pm2/dump.pm2`, `dump.pm2.bak` | 있음(pm2가 실행 환경을 저장) |
| 서버 로그(`/var/log` 전체), `/var/backups`, `/tmp`, `/etc`, `/home1`, `/root` 셸 기록 | 0 |
| 서버 git 이력(`git log --all -S`) | 0 |
| PC Claude 세션 기록 | 1개 파일(이번 세션 transcript `.jsonl`) |
| PC `.claude` 나머지(메모리 등) | 0 |
| PC 저장소 작업트리·git 이력 | 0 |
| PC Git Bash·PowerShell 기록 | 0 |
| PC 임시·오프사이트 폴더 | 0 |
| Vercel 환경변수 | 있음(정상, 대시보드라 미점검) |
| 그 밖 | 세션 대화 내용이 모델 서비스로 전송됨(점검·삭제 불가) → 교체로 옛 키를 무효화하는 것이 근본 대책 |

## 4. 무중단 교체 순서

사장님이 정한 순서(서버에서 새 키 생성 → Vercel 입력 → 재배포 → 서버 전환 → 옛 키 폐기)를 그대로 하면 **Vercel 재배포 직후부터 서버 전환까지** Vercel이 새 키로 부르는데 서버는 옛 키만 받아 401이 난다(회원 수동 검색·키워드 추천·크론의 Vercel 경유 호출 실패).
그래서 0단계로 서버가 **잠시 두 키를 함께 받도록** 작은 코드 변경을 먼저 넣는 안(A)을 권한다.

### A안 (권장, 끊김 0)

0. **코드(배포 승인 필요):** `server.js` 인증을 `SCRAPER_API_KEY` 또는 `SCRAPER_API_KEY_NEXT`/`SCRAPER_API_KEY_PREV`(비어 있으면 무시) 중 하나와 일치하면 통과로 바꾼다. 비교는 `crypto.timingSafeEqual`. 어느 키로 통과했는지만 `auth=main|next|prev` 개수로 /health 또는 로그에 남긴다(값 없음).
   크론 시간대 밖에 배포, `.env` 읽은 셸에서 `pm2 restart --update-env` → `pm2 save`.
1. **서버 새 키 생성(Claude, 값 비출력):** `umask 077; K=$(openssl rand -hex 32)`로 만들어 `.env`에 `SCRAPER_API_KEY_NEXT=`로 바로 기록, 화면 출력 없음. `pm2 restart --update-env`. 확인: `.env`에서 읽은 옛 키·새 키 각각으로 `curl -o /dev/null -w '%{http_code}'` → 둘 다 200.
2. **사장님이 Vercel에 입력:** 사장님이 직접 서버에 접속해 `grep '^SCRAPER_API_KEY_NEXT=' /opt/blog-rank/scraper/.env`로 값을 보고 Vercel `KOREAN_SCRAPER_KEY`(Production, 쓰는 다른 환경이 있으면 함께)에 붙여 넣는다. Claude는 값을 보거나 옮기지 않는다.
3. **재배포(사장님 Vercel Redeploy):** 확인 — 서버 `auth=next` 개수가 늘고 `auth=main` Vercel 경유 호출이 멈추는지(서버 크론의 내부 호출은 아직 main). 회원 화면 수동 검색 1회.
4. **서버 전환(Claude, 크론 실행 중 아닐 때):** `.env`에서 `SCRAPER_API_KEY`=새 값, `SCRAPER_API_KEY_PREV`=옛 값, `SCRAPER_API_KEY_NEXT`= 비움. `pm2 restart --update-env` → `pm2 save`. 이후 크론 스크립트도 새 키 사용. 실행 중이던 스크립트가 옛 키를 들고 있어도 PREV로 통과.
5. **옛 키 폐기(24시간 뒤, 아침·저녁 회차 한 번씩 정상 확인 후):** `SCRAPER_API_KEY_PREV=` 비움 → `pm2 restart --update-env` → `pm2 save` **두 번**(`dump.pm2.bak`에 남은 옛 값 제거). 확인: 옛 키 → 401, 서버 전체에서 옛 값 검색 0건(개수만).
6. 원하면 0단계 코드는 그대로 둬도 된다(다음 교체 때 재사용). 비어 있는 NEXT/PREV는 무시.

### B안 (코드 변경 없음, 짧은 끊김 감수)

크론이 없는 02:00~04:00에 1) 새 키를 `.env`에 넣고 2) 사장님이 Vercel 입력·재배포 3) 재배포 완료 순간 서버 `pm2 restart --update-env`. 2~3 사이 수 분간 Vercel→서버 호출 401(그 시간대엔 크론 없음, 회원 수동 검색만 영향). 되돌리기는 옛 값을 다시 넣는 것뿐인데 옛 값이 `.env`에서 사라지므로 A안보다 불리.

### 영향

- A안: 회원 화면·크론 모두 끊김 없음. 배포 1회(0단계) + pm2 재시작 3~4회(각 수 초, 크론 밖).
- 텔레그램·Supabase·크론 시크릿과 무관(다른 비밀). `CRON_SECRET`은 이번 노출 대상 아님.

### 되돌리기

| 단계 | 되돌리기 |
|---|---|
| 0 | `git revert` 후 push, pm2 재시작 |
| 1 | `SCRAPER_API_KEY_NEXT=` 비우고 재시작 |
| 2~3 | 사장님이 Vercel 값을 옛 키(서버 `.env`의 `SCRAPER_API_KEY`)로 되돌리고 재배포 — 서버는 여전히 두 키 모두 받음 |
| 4 | `.env`에서 `SCRAPER_API_KEY`=옛 값(PREV에서), PREV 비움, 재시작 |
| 5 이후 | 옛 키는 복구하지 않는다(노출된 키). 문제가 있으면 새 키를 다시 만든다 |

## 5. place-collect.log를 읽는 세 스크립트 → 상태 파일 방식 (낮은 우선순위, 제안만)

현재 `place-collect.log`는 로그 회전에서 빼 둠(7월부터 6.4MB, 월 약 1.4MB 증가 — 급하지 않음).

| 스크립트 | 지금 로그에서 읽는 것 | 전환안 |
|---|---|---|
| `collectPlace.mjs` `loadLastCollected` | 키워드별 마지막 수집일 | 이미 상태 파일 `place-last-collected.json`이 있고 로그는 **파일이 없을 때만** 쓰는 예비 경로. 변경 최소: 예비 경로를 회전된 `.gz`까지 읽게 하거나, 예비 경로 대신 DB(`place_keyword_days`/`place_rankings` 최근 날짜)에서 복원 |
| `backfill_links.mjs` `alwaysZeroKeywords` | 최근 4회차의 키워드별 0곳/정상 | 수집기가 회차 끝에 `place-runs.jsonl`(회차 1줄: 날짜·회차·0곳 키워드 목록·정상 키워드 수)을 남기고 백필은 그 마지막 4줄을 읽음. 기존 `held-<날짜>.json`과 같은 방식 |
| `place_backup_watch.mjs` `shrinkCheck`(`place_shrink.mjs`) | 날짜별 키워드 목록 길이(100곳↑ 개수) | 행 수는 이미 DB. 100곳↑ 개수는 `place_keyword_days.got`(12/05~)로 DB에서 셈(그날 '더 긴 목록 유지' 키워드는 기존 길이 → `place_rankings` 최대 순위로 보완), 또는 수집기가 `place-runs.jsonl`에 `ge100`을 같이 기록 |

- 순서: ① `place-runs.jsonl` 기록 추가(쓰기만, 7일 병행) ② 두 스크립트가 새 파일 우선·없으면 로그(기존) ③ 7일 비교 일치 확인 ④ 로그 회전 규칙에 `place-collect.log` 추가.
- 되돌리기: 각 단계 커밋 revert, 회전 규칙에서 해당 줄 삭제.
