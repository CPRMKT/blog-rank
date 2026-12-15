-- 즉시 조회 대기열 되돌림. 순위 데이터(place_rankings)는 건드리지 않는다.
-- 코드도 함께 되돌려야 한다(되돌리지 않으면 등록은 되고 즉시 조회만 조용히 빠진다 — 등록은 막지 않게 짜 두었다).
drop table if exists public.place_check_jobs;
