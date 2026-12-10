// 멈춤 기준(src/runGuard.js) 시험 — 가짜 로그로 각 기준이 걸리고/안 걸리는지 본다. 네이버 조회 없음.
import { evaluateRun, GUARD } from '../src/runGuard.js';

let fail = 0;
const check = (ok, msg) => { console.log(`  ${ok ? '✅' : '❌'} ${msg}`); if (!ok) fail++; };
const D = '2026-12-12';
const pl = (hm, msg) => `[${D} ${hm}:00 KST] ${msg}`;
const ol = (hm, toks) => `${D}T${hm}:00: [place-search] "x 맛집" count=300 → 200곳 (6017ms) 요청 own@1:200/100 ${toks} 전체 5171`;
// 정상 아침 회차: 08:37~11:07, 2쪽 100건 중 429 n건
function amLogs({ end = '11:07', held = 0, backoff = 0, p429 = 0, p2 = 100 } = {}) {
  const p = [pl('08:37', '플레이스 순위 수집 시작 (date=' + D + ')'), pl('08:38', '카나리 통과')];
  for (let i = 0; i < backoff; i++) p.push(pl('09:3' + i, '  ⏸ 0곳 3건 연속 -> 35분 대기 후 이어서 진행 (백오프 1회째)'));
  if (end) p.push(pl(end, `완료 — 키워드 447, 저장 447, 에러 0, 0곳보류 ${held}`));
  const o = [];
  for (let i = 0; i < p2; i++) o.push(ol('09:' + String(i % 60).padStart(2, '0'), `direct@101:${i < p429 ? 429 : 200}/${i < p429 ? 0 : 100} direct@201:429/0`));
  o.push(ol('07:10', 'direct@101:429/0'));   // 회차 밖(블로그 시간대 등) 줄은 세지 않음
  return [p.join('\n'), o.join('\n')];
}

console.log('■ 기준값', JSON.stringify(GUARD));
console.log('■ 정상 회차');
{ const [p, o] = amLogs({ p429: 5 }); const r = evaluateRun(p, o, D, 'am', 12 * 60 + 30);
  check(r.ran && r.p2 === 100 && r.p2_429 === 5 && r.breaches.length === 0, `2쪽 429 5/100(5%)·보류 0·11:07 종료 → 이상 없음 (${r.breaches.join('|') || '-'})`); }
console.log('■ ① 2쪽 429 5% 초과');
{ const [p, o] = amLogs({ p429: 6 }); const r = evaluateRun(p, o, D, 'am', 12 * 60 + 30);
  check(r.breaches.length === 1 && /429 6\/100/.test(r.breaches[0]), `6/100 → 초과 (${r.breaches[0]})`); }
console.log('■ ② 새 백오프');
{ const [p, o] = amLogs({ backoff: 1 }); const r = evaluateRun(p, o, D, 'am', 12 * 60 + 30);
  check(r.backoffs === 1 && r.breaches.some((x) => x.startsWith('백오프')), `백오프 1회 → 초과 (${r.breaches.join('|')})`); }
console.log('■ ③ 아침 13:00 넘어 종료 / 진행 중');
{ const [p, o] = amLogs({ end: '13:04' }); const r = evaluateRun(p, o, D, 'am', 22 * 60 + 40);
  check(r.breaches.some((x) => x.includes('13:04 종료')), `13:04 종료 → 초과 (${r.breaches.join('|')})`);
  const [p2, o2] = amLogs({ end: '13:00' }); const r2 = evaluateRun(p2, o2, D, 'am', 22 * 60 + 40);
  check(r2.breaches.length === 0, '13:00 정각 종료 → 이상 없음');
  const [p3, o3] = amLogs({ end: null }); const r3 = evaluateRun(p3, o3, D, 'am', 12 * 60 + 30);
  check(r3.breaches.length === 0, '12:30 에 아직 진행 중 → 아직 판단 안 함');
  const r4 = evaluateRun(p3, o3, D, 'am', 13 * 60 + 10);
  check(r4.breaches.some((x) => x.includes('끝나지 않음')), `13:10 에도 진행 중 → 초과 (${r4.breaches.join('|')})`); }
console.log('■ ④ 0곳 보류 증가(아침 최대 1·저녁 최대 3)');
{ const [p, o] = amLogs({ held: 1 }); check(evaluateRun(p, o, D, 'am', 750).breaches.length === 0, '아침 1건 → 이상 없음');
  const [p2, o2] = amLogs({ held: 2 }); const r = evaluateRun(p2, o2, D, 'am', 750);
  check(r.breaches.some((x) => x.startsWith('0곳 보류 2건')), `아침 2건 → 초과 (${r.breaches.join('|')})`);
  const pm = (h) => [pl('18:30', '플레이스 순위 수집 시작'), pl('20:56', `완료 — 키워드 447, 저장 447, 에러 0, 0곳보류 ${h}`)].join('\n');
  check(evaluateRun(pm(3), '', D, 'pm', 1360).breaches.length === 0, '저녁 3건 → 이상 없음');
  check(evaluateRun(pm(4), '', D, 'pm', 1360).breaches.some((x) => x.startsWith('0곳 보류 4건')), '저녁 4건 → 초과'); }
console.log('■ 회차 구분');
{ const [p, o] = amLogs({ held: 5 });
  const r = evaluateRun(p, o, D, 'pm', 1360);
  check(!r.ran && r.breaches.length === 0, '아침 줄만 있으면 저녁 회차는 "회차 없음"(아침 보류 5건이 저녁에 섞이지 않음)');
  const r2 = evaluateRun(p, o, '2026-12-13', 'am', 750);
  check(!r2.ran, '다른 날짜 줄은 세지 않음');
  const r3 = evaluateRun(p, o, D, 'am', 750);
  check(r3.p2 === 100, `회차 시작(08:37) 전 07:10 의 429 줄은 세지 않음 (${r3.p2}건)`); }

console.log(fail ? `\n=== 실패 ${fail}건 ===` : '\n=== 전부 통과 ===');
process.exit(fail ? 1 : 0);
