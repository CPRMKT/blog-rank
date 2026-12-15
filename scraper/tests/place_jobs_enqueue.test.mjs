// 즉시 조회 넣기(api/_lib/placeJobs.js enqueue) 시험 — 가짜 DB, 네이버·Supabase 로 보내지 않는다.
import { enqueue, MANUAL_DAILY_LIMIT } from '../../api/_lib/placeJobs.js';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✅ ' + m); } else { fail++; console.log('  ❌ ' + m); } };
delete process.env.KOREAN_SCRAPER_URL;   // 깨우기 호출 안 함
const mkSvc = (existing) => { const ins = []; const svc = async (path, opt = {}) => { if (opt.method === 'POST') { ins.push(...JSON.parse(opt.body)); return null; } return existing; }; return { svc, ins }; };
const it = (k) => ({ keyword: k, owner_id: 'u1' });
{
  const { svc, ins } = mkSvc([]);
  const r = await enqueue(svc, { storeId: 9, items: [it('a'), it('b'), it('a')], source: 'register' });
  ok(r.queued.length === 2 && ins.length === 2 && ins[0].source === 'register', '등록 2건(중복 키워드 1건 제외)');
}
{
  const { svc } = mkSvc([{ keyword: 'a', status: 'running', source: 'register' }]);
  const r = await enqueue(svc, { storeId: 9, items: [it('a')], source: 'refresh' });
  ok(!r.queued.length && r.skipped[0].reason === 'already', '이미 조회 중이면 다시 넣지 않음');
}
{
  const ex = Array.from({ length: MANUAL_DAILY_LIMIT }, () => ({ keyword: 'a', status: 'done', source: 'refresh' }));
  const { svc } = mkSvc([...ex, { keyword: 'a', status: 'done', source: 'register' }]);
  const r = await enqueue(svc, { storeId: 9, items: [it('a')], source: 'refresh' });
  ok(!r.queued.length && r.skipped[0].reason === 'limit', `⟳ 하루 ${MANUAL_DAILY_LIMIT}회 넘으면 막음`);
  const r2 = await enqueue(svc, { storeId: 9, items: [it('a')], source: 'bulk' });
  ok(r2.skipped[0].reason === 'limit', '지금 수집도 같은 한도');
}
{
  const { svc } = mkSvc([{ keyword: 'a', status: 'done', source: 'refresh' }, { keyword: 'a', status: 'done', source: 'register' }, { keyword: 'a', status: 'done', source: 'register' }]);
  const r = await enqueue(svc, { storeId: 9, items: [it('a')], source: 'refresh' });
  ok(r.queued.length === 1, '등록 직후 조회는 한도에 세지 않음(⟳ 1회 사용 → 2회째 허용)');
}
{
  const { svc } = mkSvc([{ keyword: 'a', status: 'held', source: 'register' }]);
  const r = await enqueue(svc, { storeId: 9, items: [it('a'), it('b')], source: 'resume' });
  ok(r.queued.length === 1 && r.queued[0] === 'b' && r.skipped[0].reason === 'tried_today', '재진입 이어하기: 오늘 시도한 키워드는 다시 안 넣음');
}
{
  const { svc } = mkSvc([]);
  const r = await enqueue(svc, { storeId: 9, items: [{ keyword: 'a', owner_id: null }], source: 'register' });
  ok(r.skipped[0].reason === 'no_owner', '소유자 없으면 넣지 않음');
}
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
