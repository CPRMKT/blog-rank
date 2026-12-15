// 플레이스 순위 즉시 조회 대기열(2026-12-16). 표: place_check_jobs (sql/2026-12-16_place_check_jobs.sql)
// db.js 가 service_role 로 부른다. 화면 쪽 권한 확인(매장 소유)은 db.js 가 먼저 한다.
//
// 흐름: 등록·⟳·지금 수집 → enqueue() 가 줄을 쌓고 수집 서버를 깨운다(kick) →
//       수집 서버(scraper/src/placeJobs.js)가 claim() 으로 한 건씩 꺼내 조회·저장 → finish() 로 결과 기록.
// 수집 서버의 회차 수집(collectPlace.mjs)과 같은 조회 줄(server.js runPlaceScan)을 쓰므로 둘이 동시에 몰리지 않는다.

export const MANUAL_DAILY_LIMIT = 3;            // ⟳·지금 수집: 키워드당 하루 3회(등록 직후 조회는 세지 않음)
const MANUAL = new Set(['refresh', 'bulk']);
const SOURCES = new Set(['register', 'refresh', 'bulk', 'resume', 'test']);
const STALE_MS = 5 * 60 * 1000;                 // running 인 채 5분 넘으면(서버 재시작 등) 다시 대기로

export const kstDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(d);

// 수집 서버 깨우기. 실패해도 괜찮다(서버가 5분마다 스스로도 확인한다).
export async function kick() {
  const base = (process.env.KOREAN_SCRAPER_URL || '').trim().replace(/\/$/, '');
  const key = process.env.KOREAN_SCRAPER_KEY;
  if (!base || !key) return false;
  try {
    const r = await fetch(`${base}/place-jobs/kick`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(3000) });
    return r.ok;
  } catch { return false; }
}

// items: [{ keyword, owner_id }]. 반환: { queued: [kw], skipped: [{ keyword, reason }] }
export async function enqueue(svc, { storeId, items, source }) {
  const src = SOURCES.has(source) ? source : 'register';
  const today = kstDate();
  const out = { queued: [], skipped: [] };
  if (!storeId || !Array.isArray(items) || !items.length) return out;
  const jobs = await svc(`/place_check_jobs?store_id=eq.${Number(storeId)}&kst_date=eq.${today}&select=keyword,status,source`).catch(() => []);
  const list = Array.isArray(jobs) ? jobs : [];
  const rows = [];
  const seen = new Set();
  for (const it of items) {
    const kw = String((it && it.keyword) || '').trim();
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    if (!it.owner_id) { out.skipped.push({ keyword: kw, reason: 'no_owner' }); continue; }
    const mine = list.filter((j) => j.keyword === kw);
    if (mine.some((j) => j.status === 'queued' || j.status === 'running')) { out.skipped.push({ keyword: kw, reason: 'already' }); continue; }
    // 재진입 이어하기는 그날 한 번이라도 시도했으면 다시 넣지 않는다(방문할 때마다 재조회 방지)
    if (src === 'resume' && mine.length) { out.skipped.push({ keyword: kw, reason: 'tried_today' }); continue; }
    if (MANUAL.has(src) && mine.filter((j) => MANUAL.has(j.source)).length >= MANUAL_DAILY_LIMIT) {
      out.skipped.push({ keyword: kw, reason: 'limit' }); continue;
    }
    rows.push({ owner_id: it.owner_id, store_id: Number(storeId), keyword: kw, source: src });
  }
  if (rows.length) {
    await svc('/place_check_jobs', { method: 'POST', body: JSON.stringify(rows), headers: { Prefer: 'return=minimal' } });
    out.queued = rows.map((r) => r.keyword);
    out.kicked = await kick();
  }
  return out;
}

// 한 매장의 오늘 작업 상태 + 전체 대기열에서의 순번
export async function status(svc, storeId) {
  const today = kstDate();
  const [jobs, active, recent] = await Promise.all([
    svc(`/place_check_jobs?store_id=eq.${Number(storeId)}&kst_date=eq.${today}&select=id,keyword,status,source,requested_at,next_try_at,started_at,finished_at,attempts,got,total,my_rank,saved,note&order=id.asc`).catch(() => []),
    svc(`/place_check_jobs?status=in.(queued,running)&select=id,status&order=id.asc&limit=1000`).catch(() => []),
    svc(`/place_check_jobs?status=eq.done&select=started_at,finished_at&order=id.desc&limit=20`).catch(() => []),
  ]);
  const act = Array.isArray(active) ? active : [];
  const pos = {};
  let n = act.some((j) => j.status === 'running') ? 1 : 0;
  for (const j of act) if (j.status === 'queued') pos[j.id] = ++n;
  const durs = (Array.isArray(recent) ? recent : []).map((j) => new Date(j.finished_at) - new Date(j.started_at)).filter((x) => x > 0 && x < 600000);
  const avg = durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 25000;
  const list = (Array.isArray(jobs) ? jobs : []).map((j) => ({ ...j, pos: pos[j.id] || null }));
  const manualUsed = {};
  for (const j of list) if (MANUAL.has(j.source)) manualUsed[j.keyword] = (manualUsed[j.keyword] || 0) + 1;
  return { jobs: list, avg_ms: avg, gap_ms: 11000, limit: MANUAL_DAILY_LIMIT, manual_used: manualUsed, today };
}

// 수집 서버 전용: 가장 오래된 대기 1건을 꺼낸다(한 서버·한 줄이라 경합 없음. 그래도 status=queued 조건으로 덮어쓰기 방지)
export async function claim(svc) {
  const staleBefore = new Date(Date.now() - STALE_MS).toISOString();
  await svc(`/place_check_jobs?status=eq.running&started_at=lt.${encodeURIComponent(staleBefore)}`, {
    method: 'PATCH', body: JSON.stringify({ status: 'queued', note: '서버 재시작 등으로 중단 — 다시 대기' }), headers: { Prefer: 'return=minimal' },
  }).catch(() => {});
  const now = new Date().toISOString();
  const next = await svc(`/place_check_jobs?status=eq.queued&next_try_at=lte.${encodeURIComponent(now)}&select=id,attempts&order=id.asc&limit=1`);
  if (!Array.isArray(next) || !next.length) {
    const waiting = await svc(`/place_check_jobs?status=eq.queued&select=next_try_at&order=next_try_at.asc&limit=1`).catch(() => []);
    return { job: null, next_try_at: Array.isArray(waiting) && waiting[0] ? waiting[0].next_try_at : null };
  }
  const got = await svc(`/place_check_jobs?id=eq.${next[0].id}&status=eq.queued`, {
    method: 'PATCH', body: JSON.stringify({ status: 'running', started_at: now, attempts: (next[0].attempts || 0) + 1 }),
  });
  const job = Array.isArray(got) && got[0] ? got[0] : null;
  if (!job) return { job: null, retry: true };
  const st = await svc(`/stores?id=eq.${job.store_id}&select=place_id,name`).catch(() => []);
  const pending = await svc(`/place_check_jobs?status=eq.queued&select=id&limit=1000`).catch(() => []);
  return { job: { ...job, place_id: Array.isArray(st) && st[0] ? String(st[0].place_id || '') : '', store_name: Array.isArray(st) && st[0] ? st[0].name : '' }, pending: Array.isArray(pending) ? pending.length : null };
}

// 수집 서버 전용: 결과 기록. status=queued 면 next_try_at 에 다시 시도(429·0곳 때 늦춤)
export async function finish(svc, d) {
  const allowed = new Set(['queued', 'done', 'held', 'failed']);
  if (!d || !d.id || !allowed.has(d.status)) throw new Error('bad finish');
  const int = (v) => (Number.isInteger(v) ? v : null);
  const patch = { status: d.status, note: d.note ? String(d.note).slice(0, 200) : null };
  if (d.status === 'queued') patch.next_try_at = d.next_try_at || new Date(Date.now() + 60000).toISOString();
  else {
    patch.finished_at = new Date().toISOString();
    patch.got = int(d.got); patch.total = int(d.total); patch.my_rank = int(d.my_rank);
    patch.saved = d.saved === 'existing' ? 'existing' : (d.saved === 'new' ? 'new' : null);
  }
  await svc(`/place_check_jobs?id=eq.${Number(d.id)}&status=eq.running`, { method: 'PATCH', body: JSON.stringify(patch), headers: { Prefer: 'return=minimal' } });
  return true;
}
