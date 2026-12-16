// 저장 실패 판별·처리 시험 — 네이버·DB·텔레그램으로 아무것도 보내지 않는다.
import { classify as cApi } from '../../api/_lib/saveFail.js';
import { classify as cSrv } from '../src/saveFail.js';
import { createPlaceJobs } from '../src/placeJobs.js';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✅ ' + m); } else { fail++; console.log('  ❌ ' + m); } };
process.env.CRON_SECRET = 'test-only';

console.log('1. 판별(다시 해도 안 되는 실패만)');
const cases = [
  ['permission denied for table place_rankings', 'perm:place_rankings'],
  ['new row violates row-level security policy for table "stores"', 'rls:stores'],
  ['new row for relation "store_place_keywords" violates check constraint "store_place_keywords_owner_required"', 'check:store_place_keywords_owner_required'],
  ['null value in column "owner_id" of relation "x" violates not-null constraint', 'null:owner_id'],
  ['owner required', 'owner'],
  ['db save_place_rankings HTTP 500: {"ok":false,"error":"permission denied for table place_rankings","permanent":true}', 'perm:place_rankings'],
  ['HTTP 429 Too Many Requests', null],
  ['The operation was aborted due to timeout', null],
  ['HTTP 503: upstream connect error', null],
];
for (const [m, key] of cases) {
  const a = cApi(m), b = cSrv(m);
  ok(JSON.stringify(a) === JSON.stringify(b) && (a ? a.key : null) === key, `${key || '일시 오류(재시도)'} ← "${m.slice(0, 50)}"`);
}

console.log('2. 즉시 조회 저장이 권한 오류면 재시도 없이 "저장 실패 — 원인"');
{
  const fin = [], alerts = [];
  const db = async (action, data) => {
    if (action === 'save_place_rankings') throw new Error('db save_place_rankings HTTP 500: {"ok":false,"error":"permission denied for table place_rankings","permanent":true}');
    if (action === 'place_jobs_finish') { fin.push(data); return { ok: true }; }
  };
  const scan = async () => ({ items: Array.from({ length: 150 }, (_, i) => ({ rank: i + 1, placeId: String(i) })), meta: { pages: [{ src: 'own', start: 1, status: 200, got: 100 }], total: 150 } });
  const w = createPlaceJobs({ scan, db, log: () => {}, onSaveFail: (pf, a, wh) => alerts.push([pf.key, a, wh]) });
  const t = Date.now();
  await w._runOne({ id: 7, keyword: 'k', store_id: 1, owner_id: 'u', source: 'register', attempts: 1, place_id: '3' });
  ok(fin.length === 1 && fin[0].status === 'failed' && fin[0].note === '저장 실패 — place_rankings 표 권한 없음', '실패로 끝내고 원인을 남김');
  ok(Date.now() - t < 3000, '저장 재시도(5초·15초) 없이 바로');
  ok(alerts.length === 1 && alerts[0][0] === 'perm:place_rankings', '알림 1회 요청(같은 원인은 서버가 하루 1회로 묶음)');
}
{
  const fin = [];
  let n = 0;
  const db = async (action, data) => {
    if (action === 'save_place_rankings') { n++; throw new Error('db save_place_rankings HTTP 504: gateway timeout'); }
    if (action === 'place_jobs_finish') { fin.push(data); return { ok: true }; }
  };
  const scan = async () => ({ items: Array.from({ length: 150 }, (_, i) => ({ rank: i + 1, placeId: String(i) })), meta: { pages: [], total: 150 } });
  const w = createPlaceJobs({ scan, db, log: () => {} });
  await w._runOne({ id: 8, keyword: 'k', store_id: 1, owner_id: 'u', source: 'register', attempts: 1 });
  ok(n === 3 && fin[0].status === 'queued' && !/^저장 실패/.test(fin[0].note), '일시 오류는 지금처럼 다시 시도(빨간 표시 아님)');
}
console.log(`\n결과: 통과 ${pass} / 실패 ${fail}`);
process.exit(fail ? 1 : 0);
