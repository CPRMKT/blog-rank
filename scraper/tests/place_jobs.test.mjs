// 즉시 조회 일꾼(src/placeJobs.js) 시험 — 네이버·DB 로 아무것도 보내지 않는다(가짜 scan·db).
//   node tests/place_jobs.test.mjs
import { createPlaceJobs, judge, backoffMs, nextExtra } from '../src/placeJobs.js';

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✅ ' + m); } else { fail++; console.log('  ❌ ' + m); } };
process.env.CRON_SECRET = 'test-only';

const mk = (n, start = 1) => Array.from({ length: n }, (_, i) => ({ rank: start + i, placeId: String(1000 + i), name: 'p' + i }));
const page = (st, got, start = 1, src = 'own') => ({ src, start, status: st, got });

function harness(scans) {
  const calls = { save: [], finish: [], scan: 0 };
  const db = async (action, data) => {
    if (action === 'save_place_rankings') { calls.save.push(data); return { ok: true, kept: 'new' }; }
    if (action === 'place_jobs_finish') { calls.finish.push(data); return { ok: true }; }
    throw new Error('unexpected ' + action);
  };
  const scan = async () => { const s = scans[Math.min(calls.scan, scans.length - 1)]; calls.scan++; if (s instanceof Error) throw s; return s; };
  const w = createPlaceJobs({ scan, db, log: () => {} });
  return { w, calls };
}
const job = (o = {}) => ({ id: 1, keyword: '시험 키워드', store_id: 99, owner_id: 'u1', source: 'register', attempts: 1, place_id: '1004', ...o });

console.log('1. 판단 함수');
ok(judge(mk(5), { pages: [page(429, 0)] }).blocked, '1쪽 429 → 제한');
ok(judge([], { pages: [page(200, 0)] }).blocked, '0곳 → 제한');
ok(!judge(mk(100), { pages: [page(200, 100), page(429, 0, 101, 'direct')] }).blocked, '2쪽 429 만으로는 제한 아님');
ok(judge(mk(100), { pages: [page(200, 100), page(429, 0, 101, 'direct')] }).page2_429, '2쪽 429 감지');
ok(backoffMs(1) === 30000 && backoffMs(2) === 60000 && backoffMs(3) === 120000 && backoffMs(9) === 600000, '늦춤 30→60→120초…최대 10분');
ok(nextExtra(0, true) === 5000 && nextExtra(30000, true) === 30000 && nextExtra(5000, false) === 3000 && nextExtra(1000, false) === 0, '2쪽 429 추가 대기 +5초(최대 30초), 정상이면 −2초');

console.log('2. 정상 조회 → 저장·완료');
{
  const { w, calls } = harness([{ items: mk(300), meta: { pages: [page(200, 100)], total: 777, op: 'getRestaurants', listOk: true } }]);
  await w._runOne(job());
  const s = calls.save[0], f = calls.finish[0];
  ok(s && s.keep_longer === true && s.owner_id === 'u1' && s.rows.length === 300, '회차 수집과 같은 저장(keep_longer, 소유자 지정, 300곳)');
  ok(s && s.list_meta.run === 'manual' && s.list_meta.total === 777 && s.list_meta.op === 'getRestaurants', 'list_meta run=manual·전체 수·op 기록');
  ok(/^\d{4}-\d{2}-\d{2}$/.test(s.checked_date), '오늘(KST) 날짜로 저장');
  ok(f && f.status === 'done' && f.my_rank === 5 && f.got === 300 && f.total === 777, '완료 기록 + 이 매장 순위(5위)');
}

console.log('3. 429 → 늦춰 다시 / 3회째 → 보류(저장 없음)');
{
  const { w, calls } = harness([{ items: [], meta: { pages: [page(429, 0)], total: null } }]);
  const t = Date.now();
  await w._runOne(job({ attempts: 1 }));
  const f = calls.finish[0];
  ok(calls.save.length === 0, '저장하지 않음');
  ok(f.status === 'queued' && new Date(f.next_try_at) - t >= 29000, '대기로 되돌리고 30초 뒤 다시');
  ok(w.state().pauseLeftMs > 25000 && w.state().bad === 1, '일꾼 전체가 30초 늦춤');
  await w._runOne(job({ attempts: 2 }));
  ok(calls.finish[1].status === 'queued' && w.state().bad === 2 && w.state().pauseLeftMs > 55000, '연속 2번째 → 60초 늦춤');
  await w._runOne(job({ attempts: 3 }));
  ok(calls.finish[2].status === 'held' && calls.save.length === 0, '3회째 → 보류(다음 회차가 채움)');
}

console.log('4. 429 흉내(시험 스위치) — scan 을 부르지 않는다');
{
  const { w, calls } = harness([{ items: mk(300), meta: { pages: [page(200, 100)], total: 300 } }]);
  w.simulate(1);
  await w._runOne(job());
  ok(calls.scan === 0 && calls.finish[0].status === 'queued', '흉내 1건: 네이버 조회 없이 늦춤 처리');
  await w._runOne(job({ attempts: 2 }));
  ok(calls.scan === 1 && calls.finish[1].status === 'done' && w.state().bad === 0, '흉내 끝나면 정상 조회·연속 카운터 초기화');
}

console.log('5. 축소 응답(100곳 미만) → 한 번 더 조회해 큰 쪽');
{
  const { w, calls } = harness([
    { items: mk(40), meta: { pages: [page(200, 40)], total: 40 } },
    { items: mk(90), meta: { pages: [page(200, 90)], total: 90 } },
  ]);
  await w._runOne(job());
  ok(calls.scan === 2 && calls.save[0].rows.length === 90 && calls.save[0].list_meta.total === 90, '40곳 → 재조회 90곳 채택');
}
{
  const { w, calls } = harness([
    { items: mk(40), meta: { pages: [page(200, 40)], total: 40 } },
    { items: mk(41), meta: { pages: [page(200, 41)], total: 41 } },
  ]);
  await w._runOne(job());
  ok(calls.save[0].rows.length === 40, '재조회가 1.5배 미만이면 첫 결과 유지');
}

console.log('6. 오류 처리');
{
  const { w, calls } = harness([new Error('LIST_PAGE_UNAVAILABLE 목록 없음')]);
  await w._runOne(job());
  ok(calls.finish[0].status === 'failed' && /업종 미지원/.test(calls.finish[0].note), '업종 미지원 → 실패(재시도 없음)');
}
{
  const { w, calls } = harness([new Error('scan hard-timeout 90s')]);
  await w._runOne(job({ attempts: 1 }));
  ok(calls.finish[0].status === 'queued', '일시 오류 → 1분 뒤 다시');
  await w._runOne(job({ attempts: 3 }));
  ok(calls.finish[1].status === 'failed', '3회째 오류 → 실패');
}
{
  const { w, calls } = harness([{ items: mk(300), meta: { pages: [page(200, 100), page(429, 0, 101, 'direct')], total: 500 } }]);
  await w._runOne(job());
  ok(w.state().extra === 5000 && w.state().pauseLeftMs > 4000, '2쪽 429 → 다음 조회까지 5초 더 쉼');
  ok(calls.finish[0].my_rank === 5, '저장은 그대로');
}
{
  const { w, calls } = harness([{ items: mk(150), meta: { pages: [page(200, 100)], total: 150 } }]);
  await w._runOne(job({ place_id: '999999' }));
  ok(calls.finish[0].status === 'done' && calls.finish[0].my_rank === null, '받은 범위에 없으면 순위 null(=N위 밖)');
}

console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
