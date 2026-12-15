-- 플레이스 순위 즉시 조회 대기열 (2026-12-16, 대표 결정: 등록 즉시 조회)
-- 키워드를 등록하거나 카드의 ⟳/지금 수집을 누르면 여기 한 줄이 쌓이고,
-- 수집 서버(NCP, src/placeJobs.js)가 한 건씩 꺼내 조회해 회차 수집과 같은 표(place_rankings)에 저장한다.
-- 화면은 /api/db(place_check_status)로 진행 상태만 읽는다. 표 자체는 service_role 전용.
-- 되돌림: sql/2026-12-16_place_check_jobs_rollback.sql (표만 지운다 — 순위 데이터와 무관)

create table if not exists public.place_check_jobs (
  id            bigint generated always as identity primary key,
  owner_id      uuid   not null,                 -- 저장할 계정(키워드 행의 소유자)
  store_id      bigint not null,
  keyword       text   not null,
  source        text   not null check (source in ('register', 'refresh', 'bulk', 'resume', 'test')),
  status        text   not null default 'queued' check (status in ('queued', 'running', 'done', 'held', 'failed')),
  kst_date      date   not null default ((now() at time zone 'Asia/Seoul')::date),
  requested_at  timestamptz not null default now(),
  next_try_at   timestamptz not null default now(),
  started_at    timestamptz,
  finished_at   timestamptz,
  attempts      int    not null default 0,
  got           int,          -- 받은 곳 수
  total         int,          -- 네이버 전체 수
  my_rank       int,          -- 이 매장 순위(없으면 null = 받은 범위 밖)
  saved         text,         -- 'new' | 'existing'(같은 날 더 긴 목록 유지)
  note          text
);

create index if not exists place_check_jobs_pick on public.place_check_jobs (status, next_try_at, id);
create index if not exists place_check_jobs_store_day on public.place_check_jobs (store_id, kst_date);

alter table public.place_check_jobs enable row level security;   -- 정책 없음 = anon·authenticated 접근 불가
revoke all on public.place_check_jobs from anon, authenticated;
grant all on public.place_check_jobs to service_role;
