// 플레이스 2쪽(51위~) 진단 — **조회 전용(DB 저장 0건)**. 2026-12-04 승인(심야 23:00~05:00, 총 요청 15건 이하).
//
// 왜: 11/26부터 대부분 키워드가 50곳(1쪽)에서 끊긴다. 수집 코드는 상태코드·본문을 남기지 않아
// 2쪽 요청이 실패(HTTP 오류)인지, 빈 목록인지, 다른 모양인지 알 수 없다. 이 도구가 그걸 기록한다.
//
// 확인 항목(키워드마다):
//   · 페이지 자체가 쏘는 목록 GraphQL 응답(추가 요청 아님): 상태코드, display/start, 목록 길이, total
//   · 직접 호출 1쪽(start=1, display=50)과 2쪽(start=51, display=50): 상태코드, 본문 모양, total, 받은 개수
//   · 변형(선택): 1쪽을 display=100 으로 한 번에 받기
//   · 대기 후 같은 2쪽 요청이 회복되는지(2회차)
//
// '요청 1건' = 네이버로 나간 검색 동작 하나: 목록 페이지 열기 1건(그 페이지가 스스로 쏘는 GraphQL 포함), 직접 GraphQL 1건.
//
// 안전장치:
//   · KST 23:00~04:59 에만 돈다(--force 없이는). 도중에 05:00 이 되면 멈춘다.
//   · 수집(collect.mjs / collectPlace.mjs)이 돌고 있으면 시작하지 않고, 도중이면 멈춘다.
//   · 요청 상한(기본 15, 최대 15). 상한에 닿으면 그 자리에서 끝낸다.
//   · 유효기간(EXPIRES) 이후에는 --force 없이는 안 돈다.
//   · DB·API 저장 호출 없음. 결과는 로그 파일에만 쓴다.
//
// 사용: node tools/page2_diag.mjs [--keywords=a,b,c] [--variant=키워드] [--gap=60] [--inner-gap=20] [--wait-min=25] [--max-requests=15] [--force]
// 결과: /var/log/blog-rank-scraper/page2-diag-<날짜>.jsonl (요청별 1줄) / .txt (요약)
import fs from 'fs';
import { execSync } from 'child_process';
import { initBrowser, closeBrowser } from '../src/scraper.js';
import { inspectCapture, isListOp, findInput } from '../src/captureSelect.js';

const arg = (k, d) => { const m = process.argv.find((a) => a.startsWith(`--${k}=`)); return m ? m.slice(k.length + 3) : d; };
const has = (k) => process.argv.includes(`--${k}`);

const KEYWORDS = arg('keywords', '강남 맛집,화양동 맛집').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 3);
const VARIANT = arg('variant', '해운대 맛집').trim();          // display=100 변형을 볼 키워드(빈 값이면 생략)
const GAP_MS = Math.max(30000, parseInt(arg('gap', '60'), 10) * 1000);           // 키워드 사이
const INNER_GAP_MS = Math.max(10000, parseInt(arg('inner-gap', '20'), 10) * 1000); // 같은 키워드 안 요청 사이
const WAIT_MS = Math.max(10, parseInt(arg('wait-min', '25'), 10)) * 60000;          // 1회차 → 2회차 대기
const MAX_REQ = Math.min(15, Math.max(1, parseInt(arg('max-requests', '15'), 10)));
const FORCE = has('force');
const EXPIRES = '2026-12-10';

const LOG_DIR = process.env.DIAG_LOG_DIR || '/var/log/blog-rank-scraper';
const MOBILE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) ' +
  'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const kst = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Seoul', dateStyle: 'short', timeStyle: 'medium' }).format(new Date());
const kstDate = () => kst().slice(0, 10);
const kstHour = () => parseInt(kst().slice(11, 13), 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const inWindow = () => { const h = kstHour(); return h >= 23 || h < 5; };

const OUT = `${LOG_DIR}/page2-diag-${kstDate()}.jsonl`;
const TXT = `${LOG_DIR}/page2-diag-${kstDate()}.txt`;
const T = [];
const log = (m) => { const line = `[${kst()} KST] ${m}`; console.log(line); T.push(line); };
const rec = (o) => { fs.appendFileSync(OUT, JSON.stringify({ t: kst(), ...o }) + '\n'); };

const collecting = () => {
  for (const p of ['[c]ollectPlace.mjs', '[c]ollect.mjs']) {
    try { execSync(`pgrep -f "${p}"`, { stdio: 'ignore' }); return p.replace(/[[\]]/g, ''); } catch {}
  }
  return null;
};

let used = 0;
const canSend = () => {
  if (used >= MAX_REQ) { log(`요청 상한 ${MAX_REQ}건 도달 — 중단`); return false; }
  if (!FORCE && !inWindow()) { log('허용 시간(23:00~04:59) 밖 — 중단'); return false; }
  const c = collecting(); if (c) { log(`${c} 실행 중 — 중단`); return false; }
  return true;
};

// 응답 본문 모양 요약: 연산자별 errors, data 키, 'items' 배열이 있는 자리마다 길이·total 류 숫자·장소/광고 수·앞 3개 id
function summarize(j) {
  const ops = Array.isArray(j) ? j : [j];
  return ops.map((op) => {
    const out = { keys: op && typeof op === 'object' ? Object.keys(op) : typeof op, errors: null, lists: [] };
    if (op && op.errors) out.errors = op.errors.map((e) => ({ message: String(e.message || '').slice(0, 200), code: e.extensions && (e.extensions.code || e.extensions.errorCode) }));
    (function dig(o, path) {
      if (!o || typeof o !== 'object') return;
      if (Array.isArray(o)) { o.forEach((e, i) => dig(e, `${path}[${i}]`)); return; }
      const nums = {};
      for (const k in o) if (/total|count$|hasNext|isLast/i.test(k) && (typeof o[k] === 'number' || typeof o[k] === 'boolean' || (typeof o[k] === 'string' && /^\d+$/.test(o[k])))) nums[k] = o[k];
      if (Array.isArray(o.items)) {
        const it = o.items;
        const place = it.filter((x) => x && (x.visitorReviewCount !== undefined || x.blogCafeReviewCount !== undefined) && !(x.isAd || x.adId || x.isAdDup));
        out.lists.push({ path, len: it.length, place: place.length, nums, firstIds: place.slice(0, 3).map((x) => String(x.id)), lastId: place.length ? String(place[place.length - 1].id) : null });
      }
      for (const k in o) if (k !== 'items' && o[k] && typeof o[k] === 'object') dig(o[k], `${path}.${k}`);
    })(op && op.data, 'data');
    return out;
  });
}

async function openPage(context, keyword, round) {
  if (!canSend()) return null;
  used++;
  const page = await context.newPage();
  let cap = null; const own = [];
  page.on('request', (req) => {
    if (cap) return;
    if (!req.url().includes('api.place.naver.com/graphql') || req.method() !== 'POST') return;
    const pd = req.postData();
    if (!pd || !/PlaceList|business/i.test(pd)) return;
    const v = inspectCapture(pd);
    if (!v.accept) return;
    cap = { url: req.url(), headers: req.headers(), body: pd };
  });
  page.on('response', (res) => {
    const req = res.request();
    if (!req.url().includes('api.place.naver.com/graphql') || req.method() !== 'POST') return;
    const pd = req.postData() || '';
    if (!/PlaceList|business/i.test(pd)) return;
    own.push((async () => {
      let body = null, text = '';
      try { text = await res.text(); body = JSON.parse(text); } catch {}
      let inputs = [];
      try { const b = JSON.parse(pd); inputs = (Array.isArray(b) ? b : [b]).map((op) => { const i = findInput(op.variables) || {}; return { op: op.operationName, start: i.start, display: i.display }; }); } catch {}
      return { status: res.status(), inputs, bytes: text.length, shape: body ? summarize(body) : null, head: body ? undefined : text.slice(0, 200) };
    })());
  });
  const t0 = Date.now();
  let navStatus = 0, err = null;
  try {
    const nav = await page.goto(`https://m.place.naver.com/restaurant/list?query=${encodeURIComponent(keyword)}`, { waitUntil: 'commit', timeout: 45000 });
    navStatus = nav ? nav.status() : 0;
    await page.waitForTimeout(4000);
    for (let i = 0; i < 2 && !cap; i++) { await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)); await page.waitForTimeout(1500); }
  } catch (e) { err = e.message || String(e); }
  const ownRes = await Promise.all(own);
  rec({ round, keyword, kind: 'open', req: used, navStatus, ms: Date.now() - t0, captured: !!cap, own: ownRes, err });
  const ownLists = ownRes.flatMap((r) => (r.shape || []).flatMap((s) => s.lists.map((l) => `${l.place}곳(total ${JSON.stringify(l.nums)})`)));
  log(`#${used} ${round}회차 "${keyword}" 페이지 열기 — HTTP ${navStatus}, 캡처 ${cap ? 'O' : 'X'}, 페이지 자체 응답 ${ownRes.map((r) => r.status).join('/') || '없음'} ${ownLists.join(', ')}${err ? ' 오류 ' + err : ''}`);
  return { page, cap };
}

async function direct(context, cap, keyword, round, start, display) {
  if (!cap || !canSend()) return null;
  used++;
  const body = JSON.parse(cap.body);
  const arr = Array.isArray(body) ? body : [body];
  const idx = arr.findIndex((op) => isListOp(op));
  if (idx < 0) { rec({ round, keyword, kind: 'direct', start, display, err: '목록 입력 없음' }); return null; }
  const inp = findInput(arr[idx].variables);
  inp.start = start; inp.display = display;
  const t0 = Date.now();
  let status = 0, text = '', j = null, err = null, ctype = '';
  try {
    const res = await context.request.post(cap.url, { headers: cap.headers, data: Array.isArray(body) ? arr : arr[0], timeout: 15000 });
    status = res.status(); ctype = res.headers()['content-type'] || '';
    text = await res.text();
    try { j = JSON.parse(text); } catch {}
  } catch (e) { err = e.message || String(e); }
  const shape = j ? summarize(j) : null;
  rec({ round, keyword, kind: 'direct', req: used, start, display, status, ctype, bytes: text.length, ms: Date.now() - t0, shape, head: j ? undefined : text.slice(0, 300), err });
  const lists = (shape || []).flatMap((s) => s.lists.map((l) => `${l.place}곳(목록 ${l.len}, ${JSON.stringify(l.nums)})`));
  const errs = (shape || []).flatMap((s) => (s.errors || []).map((e) => e.message));
  log(`#${used} ${round}회차 "${keyword}" start=${start} display=${display} — HTTP ${status} ${ctype.split(';')[0]} ${text.length}B → ${lists.join(', ') || '목록 없음'}${errs.length ? ' errors: ' + errs.join(' | ') : ''}${err ? ' 오류 ' + err : ''}`);
  return { status, place: (shape || []).reduce((a, s) => a + s.lists.reduce((b, l) => b + l.place, 0), 0) };
}

async function main() {
  if (!FORCE && kstDate() > EXPIRES) { console.log(`유효기간(${EXPIRES}) 지남 — --force 없이는 실행 안 함`); return; }
  if (!FORCE && !inWindow()) { console.log('허용 시간(23:00~04:59) 밖 — 실행 안 함'); return; }
  const c = collecting(); if (c) { console.log(`${c} 실행 중 — 실행 안 함`); return; }
  log(`2쪽 진단 시작 — 키워드 ${KEYWORDS.join(', ')} / 변형 ${VARIANT || '없음'} / 상한 ${MAX_REQ}건 / 간격 키워드 ${GAP_MS / 1000}s·안쪽 ${INNER_GAP_MS / 1000}s / 2회차 ${WAIT_MS / 60000}분 뒤 (저장 없음)`);
  const b = await initBrowser();
  const mk = () => b.newContext({ userAgent: MOBILE_UA, locale: 'ko-KR', timezoneId: 'Asia/Seoul', viewport: { width: 390, height: 844 }, isMobile: true });
  const block = (ctx) => ctx.route('**/*', (route) => { const t = route.request().resourceType(); return (t === 'image' || t === 'media' || t === 'font') ? route.abort() : route.continue(); });

  // 1회차: 키워드마다 열기 → 1쪽 → 2쪽
  for (let k = 0; k < KEYWORDS.length; k++) {
    const kw = KEYWORDS[k];
    const ctx = await mk(); await block(ctx);
    const o = await openPage(ctx, kw, 1);
    if (o && o.cap) {
      await sleep(INNER_GAP_MS); await direct(ctx, o.cap, kw, 1, 1, 50);
      await sleep(INNER_GAP_MS); await direct(ctx, o.cap, kw, 1, 51, 50);
    }
    if (o) await o.page.close().catch(() => {});
    await ctx.close().catch(() => {});
    await sleep(GAP_MS);
  }
  // 변형: display=100 한 번에
  if (VARIANT) {
    const ctx = await mk(); await block(ctx);
    const o = await openPage(ctx, VARIANT, 1);
    if (o && o.cap) { await sleep(INNER_GAP_MS); await direct(ctx, o.cap, VARIANT, 1, 1, 100); }
    if (o) await o.page.close().catch(() => {});
    await ctx.close().catch(() => {});
  }
  // 2회차: 대기 후 같은 2쪽 요청
  log(`${WAIT_MS / 60000}분 대기 후 2회차`);
  await sleep(WAIT_MS);
  for (const kw of KEYWORDS.slice(0, 2)) {
    const ctx = await mk(); await block(ctx);
    const o = await openPage(ctx, kw, 2);
    if (o && o.cap) { await sleep(INNER_GAP_MS); await direct(ctx, o.cap, kw, 2, 51, 50); }
    if (o) await o.page.close().catch(() => {});
    await ctx.close().catch(() => {});
    await sleep(GAP_MS);
  }
  log(`끝 — 네이버 요청 ${used}/${MAX_REQ}건, DB 저장 0건`);
}

main().catch((e) => log(`실패: ${e.stack || e}`)).finally(async () => {
  try { fs.appendFileSync(TXT, T.join('\n') + '\n'); } catch {}
  await closeBrowser().catch(() => {});
  process.exit(0);
});
