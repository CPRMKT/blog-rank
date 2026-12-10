// "완전한 목록이면 겹침 비교·더 긴 목록 유지 건너뜀"(2026-12-11 승인) 시험 — 네트워크·DB 없음.
// api/db.js 실제 코드를 가짜 PostgREST 에 붙여 돌린다(keep_longer.sim.mjs 와 같은 방식).
//   node scraper/tests/list_complete.sim.mjs
//
// 확인:
//   A) 12/09 "해운대 연말모임 장소" 재현: 아침 3곳 → 저녁 2곳(허용 목록 응답, 받은 수 = 전체 수) → 비교 없이 저장, 오경보 없음
//   B) op 가 없는 옛 수집 서버 → 지금과 똑같이 비교(top_mismatch)
//   C) 신규 오픈 목록이 "전체 수 = 받은 수"로 와도 통과하지 않는다(op 이름·listOk·filterOpening)
//   D) 10/30~11/09 오염 응답 형태(녹화본 fixture의 오픈 모듈 op)로도 통과하지 않는다
//   E) 끊긴 목록·429 섞인 목록·요청별 합계 불일치는 통과하지 않는다 → 300곳 유지 그대로
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

process.env.SUPABASE_URL = 'http://fake';
process.env.SUPABASE_SECRET_KEY = 'svc';
process.env.SUPABASE_ANON_KEY = 'anon';
process.env.CRON_SECRET = 'cron';

let T = [];
globalThis.fetch = async (url, opt = {}) => {
  const u = new URL(url);
  const p = u.pathname.replace('/rest/v1', '');
  const q = Object.fromEntries(u.searchParams);
  const reply = (j, s = 200) => ({ ok: s < 300, status: s, text: async () => JSON.stringify(j) });
  const filt = (r) =>
    (!q.keyword || r.keyword === q.keyword.replace(/^eq\./, '')) &&
    (!q.checked_date || r.checked_date === q.checked_date.slice(3)) &&
    (!q.owner_id || r.owner_id === q.owner_id.slice(3)) &&
    (!q.rank || (q.rank.startsWith('lte.') ? r.rank <= +q.rank.slice(4) : true));
  if (p === '/rpc/save_place_rankings_atomic') {
    const b = JSON.parse(opt.body);
    T = T.filter((r) => !(r.keyword === b.p_keyword && r.checked_date === b.p_checked_date && r.owner_id === b.p_owner));
    for (const r of b.p_rows) T.push({ owner_id: b.p_owner, keyword: b.p_keyword, checked_date: b.p_checked_date, rank: r.rank, place_id: r.place_id });
    return reply(b.p_rows.length);
  }
  if (p === '/place_keyword_days') return reply([], 201);
  if (p === '/place_rankings') {
    let rows = T.filter(filt);
    if (q.order === 'rank.desc') rows = rows.sort((a, b) => b.rank - a.rank);
    return reply(rows.slice(0, q.limit ? +q.limit : rows.length));
  }
  return reply([]);
};
const { default: handler } = await import('../../api/db.js');
const { isCompleteAllowlisted } = await import('../../api/_lib/listComplete.js');
const { isListOp, findInput } = await import('../src/captureSelect.js');

const call = async (data) => {
  let out; const res = { setHeader() {}, status() { return res; }, json(j) { out = j; return res; }, end() { return res; } };
  await handler({ method: 'POST', headers: { 'x-cron-secret': 'cron' }, body: { action: 'save_place_rankings', data: { owner_id: 'A', keep_longer: true, ...data } } }, res);
  return out;
};
const ids = (arr) => arr.map((id, i) => ({ rank: i + 1, placeId: String(id) }));
const ofDay = (kw, d) => T.filter((r) => r.keyword === kw && r.checked_date === d).sort((a, b) => a.rank - b.rank).map((r) => r.place_id).join(',');
const lm = (o) => ({ total: 2, run: 'pm', op: 'getRestaurants', listOk: true, pages: [{ src: 'own', start: 1, status: 200, got: 2, total: 2 }], ...o });

let fail = 0;
const check = (c, m) => { if (!c) fail++; console.log(`  ${c ? '✅' : '❌'} ${m}`); };
const D = '2026-12-09';

console.log('■ A) 짧은 완전한 목록 — 12/09 "해운대 연말모임 장소" 재현');
await call({ keyword: 'A', checked_date: D, rows: ids(['장덕', '틴타젤', 'Copen']), list_meta: lm({ total: 3, pages: [{ src: 'own', start: 1, status: 200, got: 3 }] }) });
let r = await call({ keyword: 'A', checked_date: D, rows: ids(['장덕', 'Copen']), list_meta: lm() });
check(r.kept === 'new' && r.complete === true && !r.reason && ofDay('A', D) === '장덕,Copen', `저녁 2곳 그대로 저장·오염 의심 없음 (kept=${r.kept}, complete=${r.complete}, reason=${r.reason || '-'})`);

console.log('■ B) 옛 수집 서버(op 없음) → 지금과 같음');
await call({ keyword: 'B', checked_date: D, rows: ids(['장덕', '틴타젤', 'Copen']) });
r = await call({ keyword: 'B', checked_date: D, rows: ids(['장덕', 'Copen']), list_meta: { total: 2, run: 'pm', pages: [{ src: 'own', start: 1, status: 200, got: 2 }] } });
check(r.reason === 'top_mismatch' && !r.complete, `op 없음 → 예전처럼 겹침 비교(reason=${r.reason})`);

console.log('■ C) 신규 오픈 목록이 "전체 수 = 받은 수"로 보이는 가짜 응답 → 통과 못 함');
const open9 = ids(Array.from({ length: 9 }, (_, i) => 'open' + i));
for (const [name, meta] of [
  ['오픈 op 이름', lm({ op: 'getOpeningRestaurants', listOk: false, total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] })],
  ['오픈 op 인데 listOk 를 true 로 속임', lm({ op: 'getOpeningRestaurants', listOk: true, total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] })],
  ['허용 이름이지만 filterOpening=true(listOk false)', lm({ op: 'getRestaurants', listOk: false, total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] })],
  ['허용 목록 밖 이름(getNxNewOpeningList)', lm({ op: 'getNxNewOpeningList', listOk: true, total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] })],
  ['이름이 바뀐 가짜(getSomethingElse)', lm({ op: 'getSomethingElse', listOk: true, total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] })],
]) {
  check(!isCompleteAllowlisted(meta, 9), `${name} → 완전한 목록 아님`);
}
// 실제 저장 경로: 아침 300곳 정상 목록이 있을 때 오픈 목록 9곳이 와도 '완전한 목록' 지름길로 300곳을 밀어내지 않는다
await call({ keyword: 'C', checked_date: D, rows: ids(Array.from({ length: 300 }, (_, i) => 'p' + i)) });
r = await call({ keyword: 'C', checked_date: D, rows: open9, list_meta: lm({ op: 'getOpeningRestaurants', listOk: false, total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] }) });
check(!r.complete && r.reason === 'top_mismatch', `오픈 9곳 → 지름길 안 탐, 기존 오염 방어 경로(겹침 비교)로 감 (reason=${r.reason})`);

console.log('■ D) 10/30~11/09 오염 응답 형태(녹화본) — 모양 기준으로 골랐던 op');
const here = path.dirname(fileURLToPath(import.meta.url));
const F = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'graphql-requests.json'), 'utf8'));
for (const k of Object.keys(F).filter((x) => x !== '_설명')) {
  const arr = Array.isArray(F[k]) ? F[k] : [F[k]];
  const shapePick = arr.find((op) => op && findInput(op.variables)) || arr[0];   // 오염 당시 방식: 입력 모양만 보고 첫 op
  const meta = lm({ op: String((shapePick && shapePick.operationName) || ''), listOk: isListOp(shapePick), total: 9, pages: [{ src: 'own', start: 1, status: 200, got: 9 }] });
  const ok = isCompleteAllowlisted(meta, 9);
  const want = k.startsWith('정상_');
  check(ok === want, `${k}: 모양으로 고른 op=${meta.op || '없음'} → ${ok ? '통과' : '거부'} (기대 ${want ? '통과' : '거부'})`);
}

console.log('■ E) 끊긴 목록·429·합계 불일치 → 통과 못 함, 300곳 유지 그대로');
check(!isCompleteAllowlisted(lm({ total: 900, pages: [{ src: 'own', start: 1, status: 200, got: 100 }, { src: 'direct', start: 101, status: 200, got: 100 }] }), 200), '받은 200 < 전체 900 → 아님');
check(!isCompleteAllowlisted(lm({ total: 2, pages: [{ src: 'own', start: 1, status: 200, got: 2 }, { src: 'direct', start: 101, status: 429, got: 0 }] }), 2), '429 섞임 → 아님');
check(!isCompleteAllowlisted(lm({ total: 2, pages: [{ src: 'own', start: 1, status: 200, got: 1 }] }), 2), '요청별 합계 1 ≠ 2 → 아님');
check(!isCompleteAllowlisted(lm({ total: null }), 2) && !isCompleteAllowlisted(lm({ total: 0 }), 0), '전체 수 없음·0 → 아님');
await call({ keyword: 'E', checked_date: D, rows: ids(Array.from({ length: 300 }, (_, i) => 'p' + i)) });
r = await call({ keyword: 'E', checked_date: D, rows: ids(Array.from({ length: 200 }, (_, i) => 'p' + i)), list_meta: lm({ total: 900, pages: [{ src: 'own', start: 1, status: 200, got: 100 }, { src: 'direct', start: 101, status: 200, got: 100 }, { src: 'direct', start: 201, status: 429, got: 0 }] }) });
check(r.kept === 'existing' && ofDay('E', D).split(',').length === 300, `저녁 200곳(3쪽 429) → 아침 300곳 유지 (kept=${r.kept})`);

console.log(`\n=== ${fail ? fail + '건 실패' : '전부 통과'} ===`);
process.exit(fail ? 1 : 0);
