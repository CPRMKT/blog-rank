# 네이버 전체 개수(total)·받은 개수 저장안 (2026-12-04) — 제안만, DB 변경이라 배포 금지(승인 뒤)

## 왜

- 지금 화면은 "그날 목록 행 수가 50의 배수이고 300 미만"이면 끊긴 것으로 **추정**한다(12/04 배포).
  - 이 추정은 틀린 정보를 만들지는 않는다. 다만 진짜 100곳짜리 목록도 "100위 밖(확인 불가)"로 보인다.
- 네이버 응답에는 그 검색의 전체 매장 수 `total`이 들어 있다(예: 강남 맛집 34,357 / 화양동 맛집 5,164).
  - 수집기는 12/04 배포부터 이 값을 로그(`place-list-<날짜>.jsonl`)에만 남긴다.
- DB에 같이 남기면 다음 두 가지를 얻는다.
  1. 끊김 판정이 정확해진다: `받은 수 < min(300, total)` 이면 끊김.
  2. SEO 3번 '노출 매장 수'를 300 상한이 아닌 실제 전체 수로 판정할 수 있다. 깊은 요청 우선순위안을 쓰면 목록이 대부분 100곳이 되므로 꼭 필요하다.

## 변경 내용(승인 시)

1. 새 표 1개(마이그레이션 1개):
   ```sql
   create table public.place_keyword_days (
     owner_id uuid not null default auth.uid(),
     keyword text not null,
     checked_date date not null,
     got int not null,            -- 저장한 목록 길이
     total int,                   -- 네이버 전체 매장 수(모르면 null)
     run text,                    -- 'am' | 'pm' | 'manual'
     pages jsonb,                 -- 요청별 상태코드·받은 개수(짧게)
     updated_at timestamptz not null default now(),
     primary key (owner_id, keyword, checked_date)
   );
   alter table public.place_keyword_days enable row level security;
   create policy pkd_owner on public.place_keyword_days for select using (owner_id = auth.uid());
   ```
   - 되돌리기: `drop table public.place_keyword_days;` — 다른 표는 건드리지 않는다.
   - 크기: 하루 약 376행(키워드 수), 1년 약 14만 행.
2. 쓰기: 기존 `save_place_rankings` 액션에 `got`·`total`·`run` 필드를 덧붙인다. 새 API 함수는 없다(Vercel 함수 12개 상한 유지).
   - 같은 날 더 긴 목록을 유지한 경우에는 기록하지 않는다. 그날 남은 목록과 값이 어긋나지 않게 하기 위해서다.
3. 읽기: `get_place_collected_dates`·`get_place_snapshot`·`embed_data` 에 `total` 을 덧붙인다.
   - 화면 끊김 판정: total 이 있으면 `got < min(300,total)`, 없으면(과거 날짜) 지금의 50 배수 규칙을 쓴다.
4. 과거 날짜는 채우지 않는다(값이 없다). 과거 표시 규칙은 그대로 둔다.

## 위험

- 쓰기가 키워드당 1번 늘어난다. 같은 RPC 안에서 처리하면 왕복 수는 같다. 다만 RPC 수정 = DB 함수 변경이라 함께 승인 대상이다.
- 승인 전까지는 로그 기록만 한다.
