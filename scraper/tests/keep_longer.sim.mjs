// "같은 날 더 긴 목록 유지"(2026-12-04 승인) 시뮬레이션 — 네트워크·DB 없음. api/db.js 실제 코드를 가짜 PostgREST 에 붙여 돌린다.
//   node scraper/tests/keep_longer.sim.mjs
//
// 확인:
//   1) 저장 규칙: 아침 300 → 저녁 50 이면 300 유지, 아침 50 → 저녁 300 이면 300 저장, 같은 길이면 새 목록, 계정별로 따로.
//   2) "수집됨" 판정(get_place_collected_dates 의 1위 행 존재)·화면 날짜 상태(cut)가 유지 결정에 따라 어긋나지 않는다.
//   3) 0곳 가드: 0곳은 keep_longer 경로로 지워지지 않는다(행 0개면 이 규칙이 아무것도 안 함).
//   4) 사용자 즉시 조회(크론 아님)는 예전처럼 덮어쓴다. 크론이 아닌데 keep_longer 를 보내도 무시된다.
process.env.SUPABASE_URL = 'http://fake';
process.env.SUPABASE_SECRET_KEY = 'svc';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.CRON_SECRET = 'cron';

// 가짜 표: place_rankings 행 {owner_id, keyword, checked_date, rank, place_id}
let T = [];
let M = [], META_TABLE = true;   // place_keyword_days 가짜 표
const calls = [];
globalThis.fetch = async (url, opt = {}) => {
  const u = new URL(url);
  const p = u.pathname.replace('/rest/v1', '');
  const q = Object.fromEntries(u.searchParams);
  const reply = (j, s = 200) => ({ ok: s < 300, status: s, text: async () => JSON.stringify(j) });
  calls.push(`${opt.method || 'GET'} ${p}`);
  const owner = (opt.headers && opt.headers.Authorization === 'Bearer user-A') ? 'A' : null;   // 사용자 모드 = RLS
  const filt = (r) =>
    (!q.keyword || r.keyword === q.keyword.replace(/^eq\./, '')) &&
    (!q.checked_date || (q.checked_date.startsWith('eq.') ? r.checked_date === q.checked_date.slice(3) : r.checked_date >= q.checked_date.slice(4))) &&
    (!q.owner_id || r.owner_id === q.owner_id.slice(3)) &&
    (!owner || r.owner_id === owner) &&
    (!q.rank || (q.rank.startsWith('eq.') ? r.rank === +q.rank.slice(3) : q.rank.startsWith('lte.') ? r.rank <= +q.rank.slice(4) : q.rank.slice(4, -1).split(',').map(Number).includes(r.rank)));
  if (p === '/rpc/save_place_rankings_atomic') {
    const b = JSON.parse(opt.body);
    const o = b.p_owner || owner;
    T = T.filter((r) => !(r.keyword === b.p_keyword && r.checked_date === b.p_checked_date && r.owner_id === o));
    for (const r of b.p_rows) T.push({ owner_id: o, keyword: b.p_keyword, checked_date: b.p_checked_date, rank: r.rank, place_id: r.place_id });
    return reply(b.p_rows.length);
  }
  if (p === '/place_keyword_days') {   // 네이버 전체 개수 표(2026-12-05). META_TABLE=false 면 '표 없음'(404) 흉내
    if (!META_TABLE) return reply({ message: 'relation "public.place_keyword_days" does not exist' }, 404);
    for (const r of JSON.parse(opt.body)) { M = M.filter((x) => !(x.owner_id === r.owner_id && x.keyword === r.keyword && x.checked_date === r.checked_date)); M.push(r); }
    return reply([], 201);
  }
  if (p === '/place_rankings') {
    let rows = T.filter(filt);
    if (q.order === 'rank.desc') rows = rows.sort((a, b) => b.rank - a.rank);
    const off = +(q.offset || 0), lim = q.limit ? +q.limit : rows.length;
    return reply(rows.slice(off, off + lim));
  }
  return reply([]);
};
const { default: handler } = await import('../../api/db.js');
const call = async (action, data, cron = true) => {
  let out; const res = { setHeader() {}, status() { return res; }, json(j) { out = j; return res; }, end() { return res; } };
  await handler({ method: 'POST', headers: cron ? { 'x-cron-secret': 'cron' } : { authorization: 'Bearer user-A' }, body: { action, data } }, res);
  return out;
};
const list = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ rank: i + 1, placeId: String(from + i) }));
const lenOf = (o, kw, d) => T.filter((r) => r.owner_id === o && r.keyword === kw && r.checked_date === d).length;

let fail = 0;
const check = (c, m) => { if (!c) fail++; console.log(`  ${c ? '✅' : '❌'} ${m}`); };
const D = '2026-12-05';

console.log('■ 1) 저장 규칙');
let r = await call('save_place_rankings', { keyword: 'k1', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true });
check(r.kept === 'new' && lenOf('A', 'k1', D) === 300, `아침 300 → 저장(kept=${r.kept})`);
r = await call('save_place_rankings', { keyword: 'k1', owner_id: 'A', checked_date: D, rows: list(50), keep_longer: true });
check(r.kept === 'existing' && r.existing === 300 && lenOf('A', 'k1', D) === 300, `저녁 50(상위 5곳 같음) → 기존 300 유지(kept=${r.kept}, existing=${r.existing}, 겹침 ${r.top_overlap}/${r.top_k})`);
check(T.find((x) => x.keyword === 'k1' && x.rank === 1).place_id === '1', '유지된 목록은 아침 것(1위 place 그대로)');
await call('save_place_rankings', { keyword: 'k2', owner_id: 'A', checked_date: D, rows: list(50), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'k2', owner_id: 'A', checked_date: D, rows: list(300, 500), keep_longer: true });
check(r.kept === 'new' && lenOf('A', 'k2', D) === 300, '아침 50 → 저녁 300 이면 저녁 목록 저장');
r = await call('save_place_rankings', { keyword: 'k2', owner_id: 'A', checked_date: D, rows: list(300, 700), keep_longer: true });
check(r.kept === 'new' && T.find((x) => x.keyword === 'k2' && x.rank === 1).place_id === '700', '같은 길이면 새 목록(최신 순위)으로 바꿈');
await call('save_place_rankings', { keyword: 'k3', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'k3', owner_id: 'B', checked_date: D, rows: list(50), keep_longer: true });
check(r.kept === 'new' && lenOf('B', 'k3', D) === 50 && lenOf('A', 'k3', D) === 300, '계정별로 따로 판단(B 는 자기 기존 목록이 없으므로 저장, A 300 그대로)');
r = await call('save_place_rankings', { keyword: 'k1', owner_id: 'A', checked_date: '2026-12-06', rows: list(50), keep_longer: true });
check(r.kept === 'new' && lenOf('A', 'k1', '2026-12-06') === 50, '다른 날짜는 영향 없음(다음 날 50 은 그대로 저장)');

console.log('\n■ 1-2) 일관성 확인(상위 5곳 비교, 2026-12-05)');
// 상위 changed 개를 다른 place 로 바꾼 목록(나머지는 기존과 같은 place)
const shifted = (n, changed) => list(n).map((x, i) => (i < changed ? { ...x, placeId: String(9000 + i) } : x));
await call('save_place_rankings', { keyword: 'c1', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'c1', owner_id: 'A', checked_date: D, rows: shifted(50, 2), keep_longer: true });
check(r.kept === 'existing' && lenOf('A', 'c1', D) === 300, `상위 5곳 중 3곳 겹침(60%) → 기존 300 유지 (겹침 ${r.top_overlap}/${r.top_k})`);
r = await call('save_place_rankings', { keyword: 'c1', owner_id: 'A', checked_date: D, rows: shifted(50, 3), keep_longer: true });
check(r.kept === 'new' && r.reason === 'top_mismatch' && r.top_overlap === 2 && lenOf('A', 'c1', D) === 50, `2곳만 겹침 → 오염 의심, 긴 목록 유지 안 하고 이번 50 저장 (reason=${r.reason})`);
check(T.find((x) => x.keyword === 'c1' && x.rank === 1 && x.owner_id === 'A').place_id === '9000', '저장된 목록은 이번 회차 것(가드를 통과한 새 목록)');
await call('save_place_rankings', { keyword: 'c2', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'c2', owner_id: 'A', checked_date: D, rows: list(50, 900), keep_longer: true });
check(r.kept === 'new' && r.top_overlap === 0 && lenOf('A', 'c2', D) === 50, '상위 5곳 전부 다름(다른 검색 결과가 섞인 경우) → 이번 목록 저장');
await call('save_place_rankings', { keyword: 'c3', owner_id: 'A', checked_date: D, rows: list(120), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'c3', owner_id: 'A', checked_date: D, rows: list(2), keep_longer: true });
check(r.kept === 'existing' && r.top_k === 2 && lenOf('A', 'c3', D) === 120, '짧은 쪽이 2곳이면 상위 2곳으로 비교(2/2) → 기존 유지');
r = await call('save_place_rankings', { keyword: 'c3', owner_id: 'A', checked_date: D, rows: shifted(2, 1), keep_longer: true });
check(r.kept === 'new' && lenOf('A', 'c3', D) === 2, '2곳 중 1곳만 겹침(50%) → 이번 목록 저장');
await call('save_place_rankings', { keyword: 'c4', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true });
await call('save_place_rankings', { keyword: 'c4', owner_id: 'B', checked_date: D, rows: shifted(300, 5), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'c4', owner_id: 'A', checked_date: D, rows: list(50), keep_longer: true });
check(r.kept === 'existing' && r.top_overlap === 5, '비교는 자기 계정 목록과만(B 의 다른 목록과 섞이지 않음)');
const cc = await call('get_place_collected_dates', { keywords: ['c1', 'c2'], days: 31 }, false);
check(cc.result.c1.includes(D) && (cc.cut.c1 || {})[D] === 50 && (cc.cut.c2 || {})[D] === 50, '오염 의심으로 새 목록을 저장한 날: 수집됨 O, 화면은 "50위 밖(확인 불가)"(저장된 목록과 일치)');

console.log('\n■ 2) "수집됨" 판정·화면 날짜 상태');
let c = await call('get_place_collected_dates', { keywords: ['k1', 'k2', 'k4'], days: 31 }, false);
check(c.result.k1.includes(D) && !(c.cut.k1 || {})[D], `k1 ${D}: 수집됨 O, 끊김 표시 없음(300 유지됐으므로) — '-'는 진짜 300위 밖`);
check((c.cut.k1 || {})['2026-12-06'] === 50, 'k1 12/06(50곳): "50위 밖(확인 불가)" 판정');
check(c.result.k4.length === 0, '수집 기록 없는 키워드: "수집 안 됨" 그대로');
// 아침 300 이 유지된 날, 저녁 회차가 실패·보류여도 날짜 상태는 '수집됨'
check(c.result.k1.includes(D), '저녁이 짧아 유지돼도 1위 행이 있으므로 그날은 "수집됨"(보류·수집 안 됨으로 바뀌지 않음)');

console.log('\n■ 3) 0곳 가드');
r = await call('save_place_rankings', { keyword: 'k1', owner_id: 'A', checked_date: D, rows: [], keep_longer: true });
check(r.kept === undefined, '0곳은 keep_longer 경로를 타지 않는다(수집기는 이력 있는 키워드의 0곳을 아예 저장하지 않음 — 기존 가드 그대로)');
// 위 호출은 수집기가 실제로는 보내지 않는 경우(이력 있는 키워드의 0곳). 기존 저장 경로 동작이 그대로인지만 본다.
check(lenOf('A', 'k1', D) === 0, '(참고) 기존 경로는 예전처럼 0행으로 덮는다 — 그래서 수집기 가드가 0곳을 막는다(변경 없음)');

console.log('\n■ 4) 사용자 즉시 조회는 예전처럼');
T = [];
await call('save_place_rankings', { keyword: 'u1', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true });
r = await call('save_place_rankings', { keyword: 'u1', checked_date: D, rows: list(50), keep_longer: true }, false);
check(r.kept === undefined && lenOf('A', 'u1', D) === 50, '크론이 아니면 keep_longer 무시 → 덮어씀(사용자가 누른 즉시 조회 결과가 보여야 함)');

console.log('\n■ 5) 네이버 전체 개수 표(place_keyword_days, 2026-12-05)');
T = []; M = [];
const meta = (total, run, got) => ({ total, run, pages: [{ src: 'own', start: 1, status: 200, got: Math.min(100, got) }, { src: 'direct', start: 101, status: 200, got: Math.max(0, got - 100) }, { src: 'direct', start: 201, status: 429, got: 0, token: 'x' }] });
r = await call('save_place_rankings', { keyword: 'm1', owner_id: 'A', checked_date: D, rows: list(200), keep_longer: true, list_meta: meta(861, 'am', 200) });
let m = M.find((x) => x.keyword === 'm1');
check(r.meta_saved === true && m && m.got === 200 && m.total === 861 && m.run === 'am' && m.pages.length === 3 && m.pages[2].st === 429, `아침 200곳 저장 → 표에 got 200·total 861·am·요청 3건(429 포함) 기록`);
check(m && !('token' in m.pages[2]) && Object.keys(m.pages[2]).sort().join(',') === 'g,s,src,st', '요청 기록은 정해진 4개 항목만 남김(다른 값은 버림)');
r = await call('save_place_rankings', { keyword: 'm1', owner_id: 'A', checked_date: D, rows: list(100), keep_longer: true, list_meta: meta(861, 'pm', 100) });
m = M.find((x) => x.keyword === 'm1');
check(r.kept === 'existing' && m.got === 200 && m.run === 'am' && M.length === 1, '저녁 100곳(기존 200 유지) → 표도 아침 기록 그대로(남은 목록과 짝이 맞음)');
r = await call('save_place_rankings', { keyword: 'm1', owner_id: 'A', checked_date: D, rows: list(300), keep_longer: true, list_meta: meta(861, 'pm', 300) });
m = M.find((x) => x.keyword === 'm1');
check(r.kept === 'new' && m.got === 300 && m.run === 'pm' && M.length === 1, '저녁 300곳(더 김) 저장 → 표도 저녁 기록으로 갱신(행 1개 유지)');
r = await call('save_place_rankings', { keyword: 'm2', owner_id: 'A', checked_date: D, rows: list(50), list_meta: meta(50, 'manual', 50) }, false);
check(!M.find((x) => x.keyword === 'm2'), '크론이 아닌 저장(사용자 즉시 조회)은 표에 쓰지 않음(service role 전용)');
META_TABLE = false;
r = await call('save_place_rankings', { keyword: 'm3', owner_id: 'A', checked_date: D, rows: list(120), keep_longer: true, list_meta: meta(500, 'am', 120) });
check(r.ok && r.meta_saved === false && lenOf('A', 'm3', D) === 120, '표가 없거나 실패해도 순위 저장은 그대로 성공(meta_saved=false만 남음)');
META_TABLE = true;
r = await call('save_place_rankings', { keyword: 'm4', owner_id: 'A', checked_date: D, rows: list(80), keep_longer: true });
check(r.ok && r.meta_saved === undefined && !M.find((x) => x.keyword === 'm4'), 'list_meta 를 안 보내는 옛 수집기 → 예전과 똑같이 동작');

console.log(`\n=== ${fail ? fail + '건 실패' : '전부 통과'} ===`);
process.exit(fail ? 1 : 0);
