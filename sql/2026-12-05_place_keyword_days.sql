-- 네이버 전체 개수(total)·받은 개수 기록 표 (2026-12-05 승인: 새 표만 추가, place_rankings 변경 없음, service role 전용)
-- 쓰기: /api/db save_place_rankings(크론·서비스 키)만. 화면·회원은 읽지 않는다(정책 없음 = anon/authenticated 접근 불가).
-- 되돌리기: drop table public.place_keyword_days;   (다른 표는 건드리지 않는다)
create table if not exists public.place_keyword_days (
  owner_id uuid not null,
  keyword text not null,
  checked_date date not null,
  got int not null,            -- 그날 남은(저장한) 목록 길이
  total int,                   -- 네이버 전체 매장 수(모르면 null)
  run text,                    -- 'am' | 'pm' | 'manual'
  pages jsonb,                 -- 요청별 {s:시작, st:상태코드, g:받은 개수, src}
  updated_at timestamptz not null default now(),
  primary key (owner_id, keyword, checked_date)
);
alter table public.place_keyword_days enable row level security;
revoke all on public.place_keyword_days from anon, authenticated;
grant select, insert, update on public.place_keyword_days to service_role;   -- 2026-12-05 적용 시 자동 권한이 없어 추가
comment on table public.place_keyword_days is '플레이스 키워드·날짜별 네이버 전체 개수와 수집 요청 기록(2026-12-05). service role 전용.';
