// 즉시 조회 실전 시험(2026-12-16). 서버에서 .env 를 읽은 상태로 실행한다.
//   node tools/instant_check_test.mjs --store=57 --kws="a,b,c" [--mix=2] [--sim429=2 --refresh="a"]
//   node tools/instant_check_test.mjs --store=56 --fill        (등록된 키워드 전부를 bulk 로 한 번 채움)
// --mix=N : 등록과 동시에 회차 수집처럼 /place-search 를 11초 간격으로 N번 부른다(저장 안 함) → 한 줄 섞임 확인
// 화면과 같은 서버 코드(/api/db add_linked_keyword · place_check_enqueue · place_check_status)만 쓴다.
const BASE = (process.env.COLLECTOR_BASE_URL || 'https://blog-rank-phi.vercel.app').replace(/\/$/, '');
const arg = (k, d = null) => { const h = process.argv.find((a) => a.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : (process.argv.includes(`--${k}`) ? true : d); };
const STORE = parseInt(arg('store', '0'), 10);
const KWS = String(arg('kws', '') || '').split(',').map((x) => x.trim()).filter(Boolean);
const MIX = parseInt(arg('mix', '0'), 10);
const SIM = parseInt(arg('sim429', '0'), 10);
const REFRESH = String(arg('refresh', '') || '').split(',').map((x) => x.trim()).filter(Boolean);
const FILL = !!arg('fill', false);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', timeStyle: 'medium' }).format(new Date());

const db = async (action, data) => {
  const r = await fetch(`${BASE}/api/db`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-cron-secret': process.env.CRON_SECRET }, body: JSON.stringify({ action, data }), signal: AbortSignal.timeout(60000) });
  return r.json();
};
const local = (path, method = 'GET') => fetch(`http://127.0.0.1:8080${path}`, { method, headers: { Authorization: `Bearer ${process.env.SCRAPER_API_KEY}` } }).then((r) => r.json());

if (!STORE) { console.log('--store 필요'); process.exit(1); }
const t0 = Date.now();
const sec = () => ((Date.now() - t0) / 1000).toFixed(0) + '초';

if (SIM) console.log(`[${ts()}] 429 흉내 ${SIM}건 켬 →`, JSON.stringify(await local(`/place-jobs/simulate?n=${SIM}`, 'POST')));

if (KWS.length) {
  console.log(`[${ts()}] 키워드 ${KWS.length}개 등록(add_linked_keyword, origin=place)`);
  for (const kw of KWS) {
    const r = await db('add_linked_keyword', { store_id: STORE, keyword: kw, origin: 'place' });
    console.log(`  "${kw}" → place=${r.result && r.result.place} 즉시조회=${r.result && r.result.place_job}${r.ok ? '' : ' 오류 ' + r.error}`);
  }
}
if (REFRESH.length) {
  const r = await db('place_check_enqueue', { store_id: STORE, keywords: REFRESH, source: 'refresh' });
  console.log(`[${ts()}] ⟳ ${REFRESH.join(',')} → 대기열 ${r.queued && r.queued.length}건, 건너뜀 ${JSON.stringify(r.skipped)}`);
}
if (FILL) {
  const r = await db('place_check_enqueue', { store_id: STORE, source: 'bulk' });
  console.log(`[${ts()}] 지금 수집(bulk) → 대기열 ${r.queued && r.queued.length}건, 건너뜀 ${(r.skipped || []).length}건 ${JSON.stringify((r.skipped || []).slice(0, 3))}`);
}

// 회차 수집 흉내(저장 안 함): 11초 간격으로 /place-search
const mix = (async () => {
  for (let i = 0; i < MIX; i++) {
    const kw = i % 2 ? '해운대 맛집' : '동래 맛집';
    const a = Date.now();
    const r = await local(`/place-search?keyword=${encodeURIComponent(kw)}&count=300`);
    console.log(`  [회차 흉내] "${kw}" ${r.total}곳 (${Date.now() - a}ms, 대기 포함)`);
    await sleep(11000);
  }
})();

const firstSeen = {};
let last = '';
for (;;) {
  await sleep(2000);
  const s = await db('place_check_status', { store_id: STORE });
  if (!s.ok) { console.log('상태 오류', s.error); continue; }
  const latest = {}; for (const j of s.jobs) latest[j.keyword] = j;
  const act = Object.values(latest).filter((j) => j.status === 'queued' || j.status === 'running');
  for (const j of Object.values(latest)) {
    if (!['queued', 'running'].includes(j.status) && !firstSeen[j.keyword + j.id]) {
      firstSeen[j.keyword + j.id] = sec();
      console.log(`  [${ts()}] ✓ "${j.keyword}" ${j.status} — ${j.got ?? '-'}곳(전체 ${j.total ?? '?'}) 이 매장 ${j.my_rank ? j.my_rank + '위' : (j.status === 'done' ? (j.got + '위 밖') : '-')} 저장=${j.saved || '-'} 시도 ${j.attempts} (요청부터 ${sec()})${j.note ? ' · ' + j.note : ''}`);
    }
  }
  const line = act.map((j) => `${j.keyword}:${j.status}${j.pos ? '#' + j.pos : ''}${j.note ? '(' + j.note.slice(0, 20) + ')' : ''}`).join(' ');
  if (line !== last) { if (line) console.log(`  [${ts()}] 진행 ${line}`); last = line; }
  if (!act.length) break;
}
await mix;
const s = await db('place_check_status', { store_id: STORE });
const latest = {}; for (const j of s.jobs) latest[j.keyword] = j;
const L = Object.values(latest);
console.log(`\n[${ts()}] 끝 — 전체 ${sec()} · 완료 ${L.filter((j) => j.status === 'done').length} · 보류 ${L.filter((j) => j.status === 'held').length} · 실패 ${L.filter((j) => j.status === 'failed').length} · 순위 있음 ${L.filter((j) => j.my_rank).length} · 받은 범위 밖 ${L.filter((j) => j.status === 'done' && !j.my_rank).length}`);
console.log('일꾼 상태', JSON.stringify(await local('/place-jobs/state')));
