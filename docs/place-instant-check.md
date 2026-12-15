# 플레이스 순위 즉시 조회 (2026-12-16)

대표 결정: 처음 등록한 매장·키워드도 "플레이스 순위 추적"에서 그 자리에서 순위를 볼 수 있어야 한다.

## 왜 안 됐나
- 화면은 원래 등록 직후 `/api/place-search`로 직접 조회하고 `save_place_rankings`(사용자 권한)로 저장했다.
- 2026-11-21 삭제 가드 작업(마이그레이션 `revoke_truncate_and_unused_anon_writes`, 기록: docs/place-delete-guard-2026-11.md 4-C)에서
  `authenticated`의 `place_rankings` DELETE 권한을 "안 쓰는 옛 경로"로 보고 회수했다.
- 그런데 저장 함수 `save_place_rankings_atomic`은 호출자 권한으로 "그날 행 삭제 → 삽입"을 하므로,
  그 뒤 화면 저장은 전부 권한 오류로 실패했다. 조회는 서버 로그에 남지만(예: 12/14 19:16 캡틴루이 수원광교 40개) 저장이 안 돼
  다음 회차까지 "수집 안 됨"이었다. 화면은 실패를 "재시도 대기"로만 보여 주어 드러나지 않았다.
- 크론 시간대 수동 조회 금지 규칙 때문이 아니다(그 규칙은 화면 경로를 막지 않았다).
- 권한을 되돌리지 않는다(삭제 가드 유지). 대신 조회·저장을 수집 서버로 옮겼다.

## 구조
1. 등록(`add_linked_keyword`)에서 플레이스 키워드가 새로 들어가면 서버가 `place_check_jobs`에 한 줄 넣고 수집 서버를 깨운다(`/place-jobs/kick`).
   ⟳ = `place_check_enqueue`(source=refresh), 지금 수집 = bulk, 재진입 이어하기 = resume(그날 시도했으면 다시 안 넣음).
2. 수집 서버(`scraper/src/placeJobs.js`, pm2 `blog-rank-scraper` 안)가 한 건씩 꺼내(`place_jobs_claim`) 조회하고
   회차 수집과 같은 규칙으로 저장(`save_place_rankings` + `keep_longer` + `list_meta.run='manual'`) → `place_jobs_finish`.
3. 화면은 `place_check_status`를 3초마다 읽어 카드 "조회 중…/대기 N번째" → 순위, 위쪽에 "즉시 조회 n/m 진행 중".

## 안전 기준(회차 수집과 같음)
- 조회는 server.js `runPlaceScan` 한 줄. 회차 수집(/place-search)과 섞여도 동시에 두 개가 나가지 않는다.
- 즉시 조회가 끼는 앞뒤는 최소 11초 간격(`PLACE_JOB_GAP_MS`, 회차 수집 키워드 사이 대기와 같다). 회차 수집끼리는 그대로.
- 1쪽 429 또는 0곳 → 30초→60초→…최대 10분 늦추고 그 키워드는 3회까지 다시, 넘으면 보류(다음 회차가 채움).
- 2쪽 429 → 다음 조회 전 5초씩 더(최대 30초), 정상이면 2초씩 줄임. 100곳 미만이면 한 번 더 조회해 큰 쪽(회차 수집 자체점검③).
- ⟳·지금 수집은 키워드당 하루 3회. 등록 직후 조회는 세지 않는다.
- 같은 날 회차 수집이 다시 돌면 지금 저장 규칙(더 긴 목록 유지·완전한 목록 판정)을 그대로 따른다.

## 크론 시간대
"크론 시간대 네이버 수동 조회 금지"는 **사람이 손으로 따로 조회하는 것**(서버에서 직접 실행, DOM 실험 등)을 막는 규칙으로 유지한다.
이 대기열을 통한 즉시 조회는 회차 수집과 한 줄로 섞여 같은 간격을 지키므로 크론 시간대에도 허용한다.
회차 수집은 즉시 조회 건수 × 약 20초만큼 늦게 끝날 수 있다(멈춤 기준 아침 13:00 종료 확인은 그대로).

## 시험 스위치·상태
- `GET /place-jobs/state`(Bearer): 진행 수·연속 제한 횟수·남은 늦춤 시간.
- `POST /place-jobs/simulate?n=2`(Bearer): 다음 n건(최대 5)을 네이버로 보내지 않고 1쪽 429로 처리 → 늦춤 동작 확인용.

## 되돌림
1. 코드: 이 기능 커밋 `git revert` → 푸시(Vercel) → 서버 `git pull && pm2 restart blog-rank-scraper`.
2. 표: `sql/2026-12-16_place_check_jobs_rollback.sql`(순위 데이터와 무관).
