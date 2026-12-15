# 수동 재개 절차 — 최신판 (2026-12-11 갱신)

Claude 세션 안 예약(CronCreate)은 **세션이 닫히거나 PC가 절전이면 실행되지 않는다**(12/10 14:12 첫 묶음 예약이 실제로 놓침).
그래서 판단에 필요한 것은 되도록 서버가 스스로 하게 바꿨다:

- **멈춤 기준 자동 점검**: 서버 `cron_watchdog`(12:30·22:40)가 판정해 `watchdog.log`에 "멈춤 기준" 줄을 남기고, 넘으면 텔레그램 1통(아래 2단계).
- 세션 예약은 **보고만** 맡긴다. 보고가 안 오면 사장님이 **"결과 보고해"**라고 하면 아래 1단계부터 즉시 진행한다.

모든 단계: 크론 시간대(06~14시·18:30~22:30) 네이버 수동 조회·배포 금지(아래 1단계는 로그·DB 읽기만이라 언제 해도 됨;
화면의 즉시 조회 대기열은 예외로 허용 — 사람이 손으로 따로 조회하는 것만 금지, docs/place-instant-check.md),
비밀 설정 파일(.env·pm2 설정)은 키 이름만/마스킹해서만 읽기, 삭제 도구 비활성, 키·연결 문자열 출력 금지.

## 0. 지금 대기 중인 것

| | 내용 | 원래 시각(KST) | 끝났다는 증거 | 없으면 |
|---|---|---|---|---|
| R1 | 첫 묶음 후 첫 2회차(12/11 저녁·12/12 아침) 결과 + 멈춤 기준 판정 | 12/12 14:17 (세션 예약) | 채팅 보고 | 1·2단계 |
| R2 | 3쪽 우선순위안(브랜치 `p3-priority`) 배포 **승인 요청** | R1 보고 뒤 | 채팅 요청 | R1 이 이상 없을 때만 요청. 적용 금지 |
| R3 | 다음 소유자 없는 키워드 묶음 **승인 요청** | R1 보고 뒤 | 채팅 요청 | 멈춤 기준 초과면 요청하지 않고 중단 보고 |
| R4 | 키 교체 | — | — | 사장님 "교체 시작" 전에는 아무것도 안 함 |

완료된 것(다시 하지 말 것):
- 12/06 14:1x CHECK 제약(`*_owner_required`, NOT VALID) 두 표 적용.
- 12/11 01:32 `a252426` 완전한 목록 판정 배포(Vercel+서버). 3쪽 우선순위 배포는 이것과 **하루 이상** 간격.
- 12/11 01:4x 첫 묶음 49행 적용(소유자 없는 행 246 → 197). 707·708 은 소유자 없는 채로(수집 안 함), 816 손대지 않음.
- 12/11 PC 백업 스크립트 한글·실패 판정 수정, `verify_backup.mjs` 통과 0개 처리, 멈춤 기준 점검 배포.

재개 첫 보고의 첫 줄: "예약 미실행: R1(12/12 14:17) — 지금 수동으로 진행" 또는 "미실행 없음".

## 1. 결과 보고 (읽기만, 언제 해도 됨)

1. 서버 시각·실행 중 작업: `ssh blogrank 'TZ=Asia/Seoul date; pgrep -af "collect|backfill|backup_watch|probe" | grep -v pgrep | wc -l'`
2. **멈춤 기준 자동 판정**(가장 먼저 볼 것):
   `ssh blogrank 'grep -a "멈춤 기준\|notify" /var/log/blog-rank-scraper/watchdog.log | tail -8'`
   - 12:30 줄 = 그날 아침 회차, 22:40 줄 = 아침(재확인)+저녁. "이상 없음"/"초과 N건".
   - 알림이 나갔으면 `[notify] 발송 guard-am|guard-pm` 줄이 있다.
3. 회차 상세(날짜 `D` 바꿔서):
   ```
   ssh blogrank 'cd /var/log/blog-rank-scraper; D=2026-12-12; grep -a "^\[$D" place-collect.log | grep -aE "수집 시작|완료 —|⏸|카나리"; echo "유지 $(grep -a "^\[$D" place-collect.log | grep -ac "기존 .*유지") / 오염의심 $(grep -a "^\[$D" place-collect.log | grep -ac "오염 의심") / 완전한목록 $(grep -a "^\[$D" place-collect.log | grep -ac "완전한 목록")"'
   ```
4. **완전한 목록 점검**(오경보 = 조건에 안 맞는데 건너뛴 경우): `✓ "키워드" 완전한 목록 N곳(네이버 전체 T, op X)` 줄마다
   - N = T 이고 op 가 `getRestaurants`/`getPlaceListBeauty`/`getNxList` 인지,
   - 같은 시각 out.log `[place-search] "키워드" … 요청 own@1:200/… 전체 T` 줄의 요청이 전부 200 인지.
   - 같은 날 첫 회차(아침)는 비교할 기존 목록이 없어 이 줄이 거의 안 나온다 → 실질 첫 적용은 **저녁 회차**.
5. 새 키워드 49개 수집 여부(Supabase SQL, 날짜 바꿔서):
   ```sql
   select count(distinct k.keyword) kws, count(distinct r.keyword) collected
   from store_place_keywords k
   left join place_rankings r on r.keyword = k.keyword and r.owner_id = k.owner_id and r.checked_date = '2026-12-12'
   where k.id in (801,802,803,804,805,744,745,746,747,748,749,750,751,752,753,754,755,741,742,743,734,735,736,737,738,739,740,706,709,710,711,712,713,714,715,716,602,603,604,605,606,607,608,609,610,611,612,613,614);
   ```
6. 백필: `ssh blogrank 'grep -a "^\[<날짜> 05:" /var/log/blog-rank-scraper/backfill-links.log | grep -aE "대상|완료|23514|check_violation|no_owner"'` → 23514·오류 0건.
7. 블로그 428: `select count(*) from store_keywords where id=428;` (0=사장님 삭제 확인, 1=아직 남음). 플레이스 816 은 보기만.
8. 보고 끝: 디스크 한 줄(`df -B1M /`, 90%까지 여유·하루 증가·도달 예상일), "0곳 보류 반복" 줄, 마무리 규칙 줄.

## 2. 멈춤 기준 (서버 `scraper/src/runGuard.js`, 12/11 승인)

| 기준 | 넘으면 |
|---|---|
| 2쪽(direct@101) 429 비율 > 5% | 초과 |
| 새 백오프(`⏸ 0곳 N건 연속`) 1회 이상 | 초과 |
| 아침 회차 13:00 넘어 종료(또는 13:00 에도 진행 중; 22:40 점검에서 확인) | 초과 |
| 0곳 보류 > 묶음 전(12/05~12/10) 같은 회차 최대: 아침 1건·저녁 3건 | 초과 |

- 하나라도 초과 → 다음 묶음 중단 보고(이미 적용한 묶음은 그대로 수집, 되돌리기는 사장님 판단).
- 알림 한도는 그대로: 하루 3통·종류별 1통(`guard-am`·`guard-pm`).
- 기준값 조정: 서버 `.env` 의 `GUARD_P2_429_PCT`·`GUARD_AM_END`·`GUARD_HELD_MAX_AM`·`GUARD_HELD_MAX_PM`. **끄기**: `PLACE_GUARD=0`.

## 3. 되돌리기 모음

- **첫 묶음 49행**(Supabase SQL, 한 줄씩):
  ```sql
  alter table public.store_place_keywords drop constraint store_place_keywords_owner_required;
  ```
  ```sql
  update store_place_keywords set owner_id = null
  where owner_id = '246f38bc-5279-47a6-9d4e-aed83c540a3c'
    and id in (801,802,803,804,805,744,745,746,747,748,749,750,751,752,753,754,755,741,742,743,734,735,736,737,738,739,740,706,709,710,711,712,713,714,715,716,602,603,604,605,606,607,608,609,610,611,612,613,614);
  ```
  ```sql
  alter table public.store_place_keywords add constraint store_place_keywords_owner_required check (owner_id is not null) not valid;
  ```
  기대: 소유자 없는 행 197 → 246. 이미 쌓인 그 키워드들의 순위 기록은 남는다(삭제 없음).
- **완전한 목록 판정**: `git revert a252426` → push(Vercel) → 서버 `git pull` + `pm2 restart blog-rank-scraper`. 데이터 변경 없음.
  서버만 옛날로 돌려도(op 를 안 보냄) 지금과 같은 옛 동작.
- **멈춤 기준 점검**: 즉시 끄기 = 서버 `.env` 에 `PLACE_GUARD=0`(다음 점검부터). 코드 되돌리기 = 해당 커밋 revert + 서버 `git pull`(점검은 크론이 매번 새로 실행 → 재시작 불필요).
- **PC 백업 스크립트**: 해당 커밋 revert(작업 스케줄러 설정은 안 바뀜).

## 4. 키 교체

사장님이 "교체 시작"이라고 하기 전에는 아무것도 하지 않는다(0단계 코드만 12/06 배포). 순서는 `docs/ops-2026-12/key-rotation-owner-steps.md`.
