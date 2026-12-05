# 예약 확인 작업 — 미실행 시 수동 재개 절차 (2026-12-06 작성)

Claude 세션 안 예약(CronCreate)은 **세션이 닫히거나 PC가 절전이면 실행되지 않는다.** 재개 시 아래 순서대로 한다.
모든 단계: 크론 시간대(06~14시·18:30~22:30) 네이버 수동 조회·배포 금지, 비밀 설정 파일은 마스킹해서만 읽기, 삭제 도구 비활성.

## 0. 먼저: 무엇이 실행되지 못했는지 보고

| 예약 | 원래 시각(KST) | 실행됐다는 증거 | 없으면 |
|---|---|---|---|
| A. 백필 결과·블로그 428 확인 | 12/06 05:52 | 채팅에 "05:30·05:40 백필" 결과 보고가 있음 | 미실행 → 1단계 |
| B. CHECK 제약 적용 | 12/06 14:12 | 채팅 보고 + DB에 제약 존재(아래 쿼리 2행) | 미실행 → 2단계 |
| C. 월요일 아침 회차 결과·229행 1묶음 승인 요청 | 12/07 14:17 | 채팅 보고 | 미실행 → 3단계 |

```sql
select conname, conrelid::regclass, convalidated from pg_constraint
where conname in ('store_place_keywords_owner_required','store_keywords_owner_required');
```

재개 첫 보고의 첫 줄: "예약 미실행: A/B/C 중 …(원래 시각) — 지금 수동으로 진행" 또는 "미실행 없음".

## 1. 백필 결과 확인 (읽기만, 언제 해도 됨)

1. 서버 시각: `ssh blogrank 'TZ=Asia/Seoul date'`
2. 로그: `ssh blogrank 'grep "^\[<날짜> 05:" /var/log/blog-rank-scraper/backfill-links.log'`
   - 볼 것: `no_owner` 0건, 오류(✗·error·HTTP 5xx) 0건, `added` 건수.
3. DB:
   ```sql
   select 'place' t, count(*) filter (where owner_id is null) null_all, count(*) filter (where created_at >= '<날짜> 05:00+09' and owner_id is null) null_new, count(*) filter (where created_at >= '<날짜> 05:00+09') new_rows from store_place_keywords
   union all
   select 'blog', count(*) filter (where owner_id is null), count(*) filter (where created_at >= '<날짜> 05:00+09' and owner_id is null), count(*) filter (where created_at >= '<날짜> 05:00+09') from store_keywords;
   select count(*) blog428 from store_keywords where id=428;
   ```
   - 기대값(12/06 기준): place null_all 246(816 + 229 + 태전 16), blog null_all 0, **null_new 둘 다 0**.
4. 블로그 428: 0이면 "사장님 삭제 확인", 1이면 "아직 남음". **플레이스 816은 손대지 않는다.**

## 2. CHECK 제약 적용 — 아래 조건을 **모두** 만족할 때만

- [ ] 서버 KST **14:05~18:30**(다른 시간이면 그날 또는 다음 날 이 시간대까지 기다림)
- [ ] 실행 중 작업 없음: `ssh blogrank 'pgrep -af "collect|backfill|backup_watch|probe" | grep -v pgrep'` 출력 없음
- [ ] **같은 날** 05:30·05:40 백필 확인(1단계)이 정상: `no_owner` 0, 오류 0, null_new 0
  (12/06 것을 놓쳤으면 재개한 날의 05:30·05:40 로그로 판단. 그날 백필 로그가 비었거나 크론이 안 돌았으면 적용하지 말고 보고)
- [ ] 제약이 아직 없음(0단계 쿼리 0행)

순서:
1. **적용 전 시험(되돌리는 블록):** 기대 = 소유자 없는 행도 지금은 들어감(제약 없음), 마지막에 전부 되돌림.
   ```sql
   do $$
   declare sid bigint; oid uuid; msg text := '';
   begin
     select id, owner_id into sid, oid from stores where owner_id is not null order by id limit 1;
     begin
       insert into store_place_keywords(store_id, keyword, owner_id) values (sid, '__check_test_null__', null);
       msg := msg || 'place null: 들어감 / ';
     exception when check_violation then msg := msg || 'place null: 거부 / ';
     end;
     insert into store_place_keywords(store_id, keyword, owner_id) values (sid, '__check_test_owner__', oid);
     msg := msg || 'place owner: 통과 / ';
     begin
       insert into store_keywords(store_id, keyword, owner_id) values (sid, '__check_test_null__', null);
       msg := msg || 'blog null: 들어감 / ';
     exception when check_violation then msg := msg || 'blog null: 거부 / ';
     end;
     insert into store_keywords(store_id, keyword, owner_id) values (sid, '__check_test_owner__', oid);
     msg := msg || 'blog owner: 통과';
     raise exception 'ROLLBACK_TEST_OK: %', msg;   -- 위 insert 전부 되돌림
   end $$;
   ```
   - 2026-12-06 02:1x 제약 없는 상태에서 미리 돌려 봄: `ROLLBACK_TEST_OK: place null: 들어감 / place owner: 통과 / blog null: 들어감 / blog owner: 통과`, 시험 행 0건 남음(정상).
   결과가 `ROLLBACK_TEST_OK: …` 오류로 끝나야 정상(일부러 되돌린 것). 이후 `select count(*) from store_place_keywords where keyword like '\_\_check\_test\_%'` = 0, store_keywords도 0 확인.
2. **적용(apply_migration, 한 번에 한 표씩):**
   ```sql
   alter table public.store_place_keywords add constraint store_place_keywords_owner_required check (owner_id is not null) not valid;
   ```
   ```sql
   alter table public.store_keywords add constraint store_keywords_owner_required check (owner_id is not null) not valid;
   ```
3. **적용 후 시험:** 1번 블록을 다시 실행 → 기대 = `ROLLBACK_TEST_OK: place null: 거부 / place owner: 통과 / blog null: 거부 / blog owner: 통과`. 시험 행 0건 재확인.
4. 기존 null 행 수 변화 없음 확인(place 246, blog 0).
5. **되돌리기:**
   ```sql
   alter table public.store_place_keywords drop constraint store_place_keywords_owner_required;
   alter table public.store_keywords drop constraint store_keywords_owner_required;
   ```
   (데이터 변경 없음)
6. 다음 날 05:30·05:40 백필 로그에서 `23514`/check_violation 0건 확인 후 보고.

## 3. 월요일(12/07) 아침 회차 결과 → 229행 1묶음 승인 요청 (읽기만)

- 아침 회차가 끝난 뒤(place-collect.log `완료 —` 줄) 진행. 끝나기 전이면 기다림.
- 볼 것: 시작·종료 시각, 백오프 횟수, out.log `[place-search]` 줄의 `direct@101`/`direct@201` 응답 코드별 개수와 429 비율, 더 긴 목록 유지·top_mismatch(⚠ 줄), 0곳 보류.
- 12/05(토)·12/06(일)과 비교해 주말 효과 여부.
- 키워드 592개 기준 필요한 요청 수·부족분, 깊은 요청 우선순위안(우리 매장 100위 안 찾은 키워드는 깊게 안 감, 못 찾은 키워드 우선).
- 1묶음(아이라이크미·돈카춘·가덕시골채·경주뼈숯불구이·오운미헤어·류마 = 51행) 대상 id·행 수·되돌리기 SQL과 함께 **승인 요청만**. 적용 금지.

## 4. 키 교체

사장님이 "교체 시작"이라고 하기 전에는 아무것도 하지 않는다(0단계 코드만 12/06 02:08 배포됨). 순서는 `docs/ops-2026-12/key-rotation-owner-steps.md`.
