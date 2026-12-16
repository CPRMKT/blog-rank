// 플레이스 순위 즉시 조회 일꾼(2026-12-16, 대표 결정: 등록 즉시 조회).
// 화면에서 키워드를 등록하거나 ⟳·지금 수집을 누르면 /api/db 가 place_check_jobs 에 한 줄 넣고 /place-jobs/kick 으로 깨운다.
// 여기서 한 건씩 꺼내(claim) server.js 의 같은 조회 줄(runPlaceScan)로 조회하고, 회차 수집과 같은 저장 규칙
// (save_place_rankings + keep_longer + list_meta)으로 저장한 뒤 결과를 적는다(finish).
//
// 안전 기준(회차 수집과 같다):
//  · 조회는 한 줄로만 — 회차 수집과 섞여도 동시에 두 개가 네이버로 나가지 않는다(server.js placeQueue).
//  · 즉시 조회 앞뒤로는 최소 11초 간격(회차 수집의 KEYWORD_DELAY_MS 와 같다, PLACE_JOB_GAP_MS).
//  · 1쪽이 429 이거나 0곳이면 네이버 제한으로 보고 30초→60초→…최대 10분 늦춘다. 그 키워드는 3번까지 다시 시도, 넘으면 보류(다음 회차가 채움).
//  · 2쪽(101~)이 429 면 다음 조회까지 5초씩(최대 30초) 더 쉰다. 정상이면 2초씩 줄인다.
//  · 받은 곳이 100 미만이면 한 번 더 조회해 1.5배 넘게 많으면 큰 쪽을 쓴다(회차 수집 자체점검③과 같음).
import fs from 'fs';
import { classify as classifySaveFail } from './saveFail.js';

const BASE = (process.env.COLLECTOR_BASE_URL || 'https://blog-rank-phi.vercel.app').replace(/\/$/, '');
const POLL_MS = 5 * 60 * 1000;          // 깨우는 신호를 놓쳐도 5분마다 한 번 확인
const MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 30000, BACKOFF_MAX_MS = 10 * 60 * 1000;
const EXTRA_STEP_MS = 5000, EXTRA_MAX_MS = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kstDate = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());

// 수집 서버 프로세스(pm2)에는 CRON_SECRET·텔레그램 값이 없다. 같은 폴더 .env 에서 그 줄만 읽는다(값은 어디에도 찍지 않는다).
export function envFromFile(name) {
  if (process.env[name]) return process.env[name];
  try {
    const txt = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
    const line = txt.split('\n').find((l) => new RegExp(`^\\s*${name}\\s*=`).test(l));
    if (line) return line.slice(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
  } catch {}
  return '';
}
const cronSecret = () => envFromFile('CRON_SECRET');

// 순수 판단 함수(시험용으로 따로 꺼냄)
export function judge(items, meta) {
  const p1 = meta && Array.isArray(meta.pages) ? meta.pages[0] : null;
  const p2 = meta && Array.isArray(meta.pages) ? meta.pages.find((p) => p && p.start === 101) : null;
  return {
    blocked: (p1 && p1.status === 429) || !items || items.length === 0,
    page2_429: !!(p2 && p2.status === 429),
  };
}
export const backoffMs = (bad) => Math.min(BACKOFF_BASE_MS * 2 ** Math.max(0, bad - 1), BACKOFF_MAX_MS);
export const nextExtra = (extra, page2_429) => (page2_429 ? Math.min(extra + EXTRA_STEP_MS, EXTRA_MAX_MS) : Math.max(0, extra - 2000));

export function createPlaceJobs({ scan, log = console.log, db: dbOverride, onSaveFail = null } = {}) {
  const secret = cronSecret();
  const db = dbOverride || (async (action, data = {}) => {
    const r = await fetch(`${BASE}/api/db`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-cron-secret': secret },
      body: JSON.stringify({ action, data }),
      signal: AbortSignal.timeout(45000),
    });
    const t = await r.text();
    let j; try { j = JSON.parse(t); } catch { j = null; }
    if (!r.ok || !j) throw new Error(`db ${action} HTTP ${r.status}: ${t.slice(0, 120)}`);
    return j;
  });
  const st = { busy: false, again: false, bad: 0, extra: 0, pauseUntil: 0, simulate429: 0, done: 0, held: 0, failed: 0, retried: 0, lastJob: null, wakeTimer: null };

  const finish = async (d) => {
    for (const w of [0, 5000, 15000]) {
      if (w) await sleep(w);
      try { await db('place_jobs_finish', d); return true; } catch (e) { log(`[place-jobs] 결과 기록 실패(${String(e.message).slice(0, 60)})`); }
    }
    return false;
  };
  const save = async (data) => {
    let err;
    for (const w of [0, 5000, 15000]) {
      if (w) await sleep(w);
      try { return await db('save_place_rankings', data); } catch (e) { err = e; if (classifySaveFail(e.message)) break; }   // 권한·제약 오류는 다시 해도 안 됨
    }
    throw err;
  };

  async function runOne(job) {
    const t0 = Date.now();
    const tag = `"${job.keyword}"(매장 ${job.store_id}, ${job.source}, ${job.attempts}회째)`;
    let items, meta;
    try {
      if (st.simulate429 > 0) {
        st.simulate429--;
        items = []; meta = { pages: [{ src: 'own', start: 1, status: 429, got: 0 }], total: null, simulated: true };
        log(`[place-jobs] ${tag} 429 흉내(시험) — 네이버로 보내지 않음`);
      } else {
        ({ items, meta } = await scan(job.keyword, 300, 'job'));
      }
    } catch (e) {
      const msg = String(e && e.message || e);
      if (msg.includes('LIST_PAGE_UNAVAILABLE')) {
        await finish({ id: job.id, status: 'failed', note: `업종 미지원: ${msg.slice(0, 120)}` });
        st.failed++; log(`[place-jobs] ${tag} 업종 미지원 — 실패 처리`); return;
      }
      if (job.attempts < MAX_ATTEMPTS) {
        st.retried++;
        await finish({ id: job.id, status: 'queued', next_try_at: new Date(Date.now() + 60000).toISOString(), note: `조회 오류 — 1분 뒤 다시(${msg.slice(0, 60)})` });
      } else { st.failed++; await finish({ id: job.id, status: 'failed', note: `조회 오류 ${MAX_ATTEMPTS}회: ${msg.slice(0, 100)}` }); }
      log(`[place-jobs] ${tag} 조회 오류: ${msg.slice(0, 100)}`);
      return;
    }

    const j = judge(items, meta);
    if (j.blocked) {
      st.bad++;
      const wait = backoffMs(st.bad);
      st.pauseUntil = Date.now() + wait;
      const why = meta && meta.pages && meta.pages[0] && meta.pages[0].status === 429 ? '1쪽 429' : '0곳';
      if (job.attempts < MAX_ATTEMPTS) {
        st.retried++;
        await finish({ id: job.id, status: 'queued', next_try_at: new Date(Date.now() + wait).toISOString(), note: `네이버 제한(${why}) — ${Math.round(wait / 1000)}초 늦춰 다시` });
      } else {
        st.held++;
        await finish({ id: job.id, status: 'held', note: `네이버 제한(${why}) ${MAX_ATTEMPTS}회 — 보류(다음 회차 수집이 채움)` });
      }
      log(`[place-jobs] ${tag} ${why} → 연속 ${st.bad}번째, 다음 조회까지 ${Math.round(wait / 1000)}초 늦춤${job.attempts < MAX_ATTEMPTS ? '' : ' / 보류'}`);
      return;
    }
    st.bad = 0;
    st.extra = nextExtra(st.extra, j.page2_429);

    if (items.length < 100) {
      try {
        const again = await scan(job.keyword, 300, 'job');
        if (again.items.length > items.length * 1.5) {
          log(`[place-jobs] ${tag} ${items.length}곳 → 재조회 ${again.items.length}곳(축소 응답, 큰 쪽 채택)`);
          items = again.items; meta = again.meta;
        }
      } catch { /* 첫 결과 유지 */ }
    }

    const today = kstDate();
    let r;
    try {
      r = await save({
        keyword: job.keyword, owner_id: job.owner_id, checked_date: today, rows: items, keep_longer: true,
        list_meta: { total: meta.total, run: 'manual', pages: meta.pages, op: meta.op, listOk: meta.listOk },
      });
    } catch (e) {
      // 권한·접근 규칙·제약 조건처럼 다시 해도 안 되는 실패는 재시도하지 않고 바로 "저장 실패 — 원인"으로 남긴다(화면 빨간 표시).
      // 텔레그램은 /api/db 가 같은 원인으로 이미 보냈다(하루 1회 묶음) — 여기서도 한 번 더 시도해 두면 같은 종류라 중복 발송되지 않는다.
      const pf = classifySaveFail(e.message);
      if (pf) {
        st.failed++;
        await finish({ id: job.id, status: 'failed', note: `저장 실패 — ${pf.cause}` });
        if (onSaveFail) onSaveFail(pf, 'save_place_rankings', 'place-jobs');
        log(`[place-jobs] ${tag} 저장 실패(다시 해도 안 됨) — ${pf.cause}`);
        return;
      }
      if (job.attempts < MAX_ATTEMPTS) { st.retried++; await finish({ id: job.id, status: 'queued', next_try_at: new Date(Date.now() + 60000).toISOString(), note: '저장 오류 — 1분 뒤 다시' }); }
      else { st.failed++; await finish({ id: job.id, status: 'failed', note: `저장 오류 ${MAX_ATTEMPTS}회: ${String(e.message).slice(0, 100)}` }); }
      log(`[place-jobs] ${tag} 저장 오류: ${String(e.message).slice(0, 100)}`);
      return;
    }
    const mine = job.place_id ? items.find((x) => String(x.placeId || x.place_id) === String(job.place_id)) : null;
    const kept = (r && r.kept) || 'new';
    await finish({ id: job.id, status: 'done', got: items.length, total: Number.isInteger(meta.total) ? meta.total : null, my_rank: mine ? mine.rank : null, saved: kept });
    st.done++;
    st.lastJob = { keyword: job.keyword, ms: Date.now() - t0, got: items.length, rank: mine ? mine.rank : null };
    if (st.extra) st.pauseUntil = Date.now() + st.extra;
    log(`[place-jobs] ${tag} → ${items.length}곳(네이버 전체 ${meta.total ?? '?'}) 이 매장 ${mine ? mine.rank + '위' : items.length + '위 밖'} / ${kept === 'existing' ? '같은 날 더 긴 목록 유지' : '저장'} (${Date.now() - t0}ms${st.extra ? `, 추가 대기 ${st.extra / 1000}초` : ''})`);
  }

  async function loop() {
    if (st.busy) { st.again = true; return; }
    st.busy = true;
    try {
      for (;;) {
        st.again = false;
        const wait = st.pauseUntil - Date.now();
        if (wait > 0) await sleep(wait);
        const c = await db('place_jobs_claim');
        if (c.job) { await runOne(c.job); continue; }
        if (c.retry) continue;
        if (st.again) continue;
        // 늦춰 둔 작업이 있으면 그 시각에 다시 깨운다(최대 15분 뒤)
        if (c.next_try_at) {
          const ms = Math.min(Math.max(1000, new Date(c.next_try_at) - Date.now() + 500), 15 * 60 * 1000);
          clearTimeout(st.wakeTimer); st.wakeTimer = setTimeout(() => loop().catch(() => {}), ms);
        }
        break;
      }
    } catch (e) {
      log(`[place-jobs] 대기열 확인 실패(${String(e.message).slice(0, 80)}) — 1분 뒤 다시`);
      clearTimeout(st.wakeTimer); st.wakeTimer = setTimeout(() => loop().catch(() => {}), 60000);
    } finally { st.busy = false; }
    if (st.again) return loop();
  }

  return {
    start() {
      if (!secret) { log('[place-jobs] CRON_SECRET 없음 — 즉시 조회 일꾼을 켜지 않음'); return false; }
      setInterval(() => loop().catch(() => {}), POLL_MS).unref();
      setTimeout(() => loop().catch(() => {}), 5000).unref();   // 재시작 직후 남은 작업 이어서
      log('[place-jobs] 즉시 조회 일꾼 시작');
      return true;
    },
    kick() { loop().catch(() => {}); },
    simulate(n) { st.simulate429 = Math.max(0, Math.min(5, parseInt(n, 10) || 0)); return st.simulate429; },
    state() { const { wakeTimer, ...rest } = st; return { ...rest, pauseLeftMs: Math.max(0, st.pauseUntil - Date.now()) }; },
    _runOne: runOne, _loop: loop,
  };
}
