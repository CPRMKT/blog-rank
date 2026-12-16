// Express 진입점. 인증 + /scrape + /place-search + /failures 라우트.
import express from 'express';
import fs from 'fs';
import { scrapeBlogTab, scrapeBlogRank, initBrowser, closeBrowser } from './scraper.js';
import { scrapePlaceSearchDetailed } from './placeSearch.js';
import { buildKeys, matchKey } from './authKeys.js';
import { createPlaceJobs, envFromFile } from './placeJobs.js';
import { notify } from './notify.mjs';

const PORT = parseInt(process.env.PORT || '8080', 10);
const API_KEY = process.env.SCRAPER_API_KEY;

if (!API_KEY) {
  console.error('SCRAPER_API_KEY 환경변수가 필수입니다');
  process.exit(1);
}

const app = express();
app.disable('x-powered-by');

// /health 외 모든 요청은 Bearer 토큰 검증
// 키 교체 0단계(2026-12-06 승인): SCRAPER_API_KEY 외에 _NEXT/_PREV 가 있으면 함께 받는다(src/authKeys.js).
// 둘 다 비어 있으면 지금까지와 똑같이 SCRAPER_API_KEY 하나만 받는다.
const AUTH_KEYS = buildKeys(process.env);
const authHits = { main: 0, next: 0, prev: 0, fail: 0 };   // 개수만(값·헤더는 남기지 않음)
app.use((req, res, next) => {
  if (req.path === '/health') return next();
  const hit = matchKey(AUTH_KEYS, req.headers.authorization);
  if (!hit) {
    authHits.fail++;
    return res.status(401).json({ error: 'unauthorized' });
  }
  authHits[hit]++;
  next();
});

app.get('/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), auth: { keys: AUTH_KEYS.map(([n]) => n), ...authHits } });
});

app.get('/scrape', async (req, res) => {
  const keyword = (req.query.keyword || '').toString().trim();
  const count = parseInt(req.query.count || '15', 10);
  const sort = (req.query.sort || 'date').toString() === 'rel' ? 'rel' : 'date';

  if (!keyword) return res.status(400).json({ error: 'keyword required' });
  if (!Number.isFinite(count) || count < 1 || count > 300) {
    return res.status(400).json({ error: 'count must be 1~300' });
  }

  const t0 = Date.now();
  try {
    const items = await scrapeBlogTab(keyword, count, sort);
    res.json({
      items,
      total: items.length,
      method: 'playwright',
      elapsedMs: Date.now() - t0,
      scrapedAt: new Date().toISOString(),
    });
  } catch (e) {
    console.error('[scrape error]', e);
    res.status(500).json({
      error: e.message || 'scrape failed',
      elapsedMs: Date.now() - t0,
    });
  }
});

// 매장 블로그 순위 딜스캔(최대 300위) + 매칭 조기종료. 매칭은 여기(NCP)에서 수행.
let blogRankQueue = Promise.resolve(); // /blog-rank 전용 직렬화 체인(동시 딥스캔 금지)
app.get('/blog-rank', async (req, res) => {
  const keyword = (req.query.keyword || '').toString().trim();
  const placeId = (req.query.placeId || '').toString().trim();
  const storeName = (req.query.storeName || '').toString().trim();
  const count = parseInt(req.query.count || '300', 10);

  if (!keyword) return res.status(400).json({ error: 'keyword required' });
  if (!placeId && !storeName) return res.status(400).json({ error: 'placeId or storeName required' });
  if (!Number.isFinite(count) || count < 1 || count > 300) {
    return res.status(400).json({ error: 'count must be 1~300' });
  }

  const t0 = Date.now();
  try {
    // 직렬화 뮤텍스: 블로그 딥스캔도 동시 요청 시 경합→전체 타임아웃 연쇄(키워드 연속등록 사건과 동일 패턴) 차단
    // 하드 타임아웃(90초): 스크랩이 영원히 안 끝나는 병리 상황에서도 체인이 막히지 않게 보장
    const job = () => Promise.race([
      scrapeBlogRank(keyword, { placeId, storeName, maxRank: count }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('scan hard-timeout 90s')), 90000)),
    ]);
    const p = blogRankQueue.then(job, job);
    blogRankQueue = p.then(() => {}, () => {});
    const r = await p;
    console.log(`[blog-rank] "${keyword}" → ${r && Array.isArray(r.items) ? r.items.length + '건 매칭' + (r.rank ? '(최고 ' + r.rank + '위)' : '') + ' / ' + r.scanned + '건 스캔' : '응답형식이상'} (${Date.now() - t0}ms, 대기포함)`);
    res.json({ ...r, method: 'playwright', elapsedMs: Date.now() - t0, scrapedAt: new Date().toISOString() });
  } catch (e) {
    console.error('[blog-rank error]', e);
    res.status(500).json({ error: e.message || 'blog-rank failed', elapsedMs: Date.now() - t0 });
  }
});

// 플레이스 키워드 검색 순위(1~300위)
let placeQueue = Promise.resolve(); // /place-search 전용 직렬화 체인(동시 딥스캔 금지)
// 2026-12-16 즉시 조회: 회차 수집(/place-search HTTP)과 즉시 조회 일꾼(placeJobs)이 이 한 줄을 같이 쓴다.
// 즉시 조회가 끼는 앞뒤로는 최소 간격(회차 수집의 키워드 사이 11초와 같다)을 지켜, 둘이 섞여도 네이버로 나가는 빈도가 회차 수집 단독과 같게 한다.
// 회차 수집끼리는 지금처럼 수집기가 스스로 쉬므로 여기서 더 늦추지 않는다.
const JOB_GAP_MS = parseInt(process.env.PLACE_JOB_GAP_MS || '11000', 10);
let lastScanEnd = 0, lastScanSrc = '';
function runPlaceScan(keyword, count, src = 'http') {
  const job = async () => {
    const mixed = src === 'job' || lastScanSrc === 'job';
    if (mixed) {
      const wait = lastScanEnd + JOB_GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    }
    const t0 = Date.now();
    // 즉시 조회가 낀 조회만 한 줄 남긴다(간격 확인용): 앞 조회 끝 → 이번 시작 간격
    if (mixed) console.log(`[place-scan] ${src} "${keyword}" 시작 — 앞 조회(${lastScanSrc || '-'}) 끝난 뒤 ${lastScanEnd ? ((t0 - lastScanEnd) / 1000).toFixed(1) + '초' : '-'}`);
    try {
      return await Promise.race([
        scrapePlaceSearchDetailed(keyword, count),
        new Promise((_, rej) => setTimeout(() => rej(new Error('scan hard-timeout 90s')), 90000)),
      ]);
    } finally { lastScanEnd = Date.now(); lastScanSrc = src; }
  };
  const p = placeQueue.then(job, job);
  placeQueue = p.then(() => {}, () => {});
  return p;
}
// 저장 실패 알림(2026-12-16): 다시 해도 안 되는 실패는 텔레그램으로. 같은 원인(kind)은 하루 1통, 하루 전체 상한 3통(notify.mjs 규칙 그대로).
for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']) { const v = envFromFile(k); if (v) process.env[k] = v; }
async function alertSaveFail(pf, action, where) {
  if (!pf || !pf.key) return { sent: false };
  const kind = 'savefail:' + String(pf.key).replace(/[^\w.:-]/g, '').slice(0, 60);
  const text = `🔴 blog-rank 저장 실패 — ${String(pf.cause || '').slice(0, 120)}\n어디서: ${String(where || '').slice(0, 30)} / ${String(action || '').slice(0, 60)}\n다시 시도해도 풀리지 않는 오류라 화면에 빨간 '저장 실패'로 표시하고 있습니다. (같은 원인은 오늘 다시 알리지 않습니다)`;
  const r = await notify(kind, text).catch((e) => ({ sent: false, reason: e.message }));
  console.log(`[save-fail] ${kind} ${where}/${action} → 알림 ${r.sent ? '발송' : '생략(' + (r.reason || '') + ')'}`);
  return r;
}
const placeJobs = createPlaceJobs({ scan: runPlaceScan, onSaveFail: (pf, action, where) => { alertSaveFail(pf, action, where); } });
app.get('/place-search', async (req, res) => {
  const keyword = (req.query.keyword || '').toString().trim();
  const count = parseInt(req.query.count || '50', 10);

  if (!keyword) return res.status(400).json({ error: 'keyword required' });
  if (!Number.isFinite(count) || count < 1 || count > 300) {
    return res.status(400).json({ error: 'count must be 1~300' });
  }

  const t0 = Date.now();
  try {
    // 직렬화 뮤텍스: 딥스캔(300)은 무겁다. 동시 요청이 오면 한 번에 하나씩 처리해
    // 브라우저 경합으로 전부 느려져 다 같이 타임아웃 나는 연쇄(키워드 연속등록 사건)를 차단.
    // 하드 타임아웃(90초): 병리적 무한대기에도 체인이 막히지 않게.
    const { items, meta } = await runPlaceScan(keyword, count, 'http');
    console.log(`[place-search] "${keyword}" count=${count} → ${items.length}곳 (${Date.now() - t0}ms, 대기포함) 요청 ${meta.pages.map((x) => `${x.src}@${x.start}:${x.status}/${x.got}`).join(' ')} 전체 ${meta.total ?? '?'}`);
    res.json({
      items,
      meta,   // 요청별 상태코드·받은 개수·네이버 전체 개수(기록용)
      total: items.length,
      method: 'playwright',
      elapsedMs: Date.now() - t0,
      scrapedAt: new Date().toISOString(),
    });
  } catch (e) {
    console.error('[place-search error]', e);
    res.status(500).json({
      error: e.message || 'place-search failed',
      elapsedMs: Date.now() - t0,
    });
  }
});

// 저장 실패 알림 받기(/api/db 가 권한·제약 조건 실패를 만났을 때 부른다)
app.post('/alerts/save-failure', express.json({ limit: '4kb' }), async (req, res) => {
  const b = req.body || {};
  const r = await alertSaveFail({ key: b.key, cause: b.cause }, b.action, b.where || 'api/db');
  res.json({ ok: true, sent: !!r.sent, reason: r.reason || null });
});

// 즉시 조회 대기열 깨우기(/api/db 가 작업을 넣은 직후 부른다) · 상태 · 429 흉내(시험용, 최대 5건)
app.post('/place-jobs/kick', (req, res) => { placeJobs.kick(); res.json({ ok: true }); });
app.get('/place-jobs/state', (req, res) => { res.json({ ok: true, ...placeJobs.state(), gapMs: JOB_GAP_MS }); });
app.post('/place-jobs/simulate', (req, res) => { res.json({ ok: true, simulate429: placeJobs.simulate(req.query.n) }); });

// ── 블로그 진단용 공개정보 수집 (RSS + 글 본문 통계). 검색 경로와 무관한 별도 호스트라
//    기존 place-search/blog-rank 뮤텍스·페이스에는 영향 없음. 글 본문은 순차로만 가져온다.
const MOBILE_UA_BLOG = 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1';
const BLOG_UA = { 'User-Agent': MOBILE_UA_BLOG };
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const cdata = (s) => String(s || '').replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();
const tagOf = (xml, tag) => { const m = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)); return m ? cdata(m[1]) : ''; };

// se-main-container(본문 영역)만 div 균형을 맞춰 잘라낸다 → 댓글·추천글 제외
function extractBody(html) {
  const key = 'se-main-container';
  const at = html.indexOf(key);
  if (at < 0) return null;
  let i = html.lastIndexOf('<div', at);
  if (i < 0) i = at;
  let depth = 0, j = i;
  const re = /<div\b|<\/div>/gi;
  re.lastIndex = i;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    j = re.lastIndex;
    if (depth === 0) break;
    if (j - i > 600000) break;
  }
  return html.slice(i, j);
}
function bodyStats(html) {
  const seg = extractBody(html);
  if (!seg) return null;
  const imgCount = (seg.match(/<img\b[^>]*>/gi) || []).filter((t) => !/se-sticker|emoticon/i.test(t)).length;
  const text = seg.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#8203;|​/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  // 과최적화 판정용: 2글자 이상 한글 토큰 최다 반복 횟수
  const freq = {};
  for (const t of text.match(/[가-힣]{2,}/g) || []) freq[t] = (freq[t] || 0) + 1;
  let topToken = '', topCount = 0;
  for (const [t, c] of Object.entries(freq)) if (c > topCount) { topToken = t; topCount = c; }
  // 체험단·협찬 표기 여부(감점이 아니라 정보로 쓴다)
  const sponsored = /체험단|협찬|제공받아|제공 받아|원고료|소정의 (원고료|수수료)|무상으로 제공/.test(text);
  return { charCount: text.length, imgCount, topToken, topCount, sponsored };
}

app.get('/blog-profile', async (req, res) => {
  const blogId = (req.query.id || '').toString().trim().replace(/[^A-Za-z0-9_-]/g, '');
  const bodies = Math.min(15, Math.max(0, parseInt(req.query.bodies || '10', 10)));
  if (!blogId) return res.status(400).json({ error: 'id required' });
  const t0 = Date.now();
  try {
    const rr = await fetch(`https://rss.blog.naver.com/${blogId}.xml`, { headers: BLOG_UA });
    if (!rr.ok) return res.status(502).json({ error: `RSS ${rr.status}`, blogId });
    const xml = await rr.text();
    const chunks = xml.split('<item>').slice(1);
    const items = chunks.map((c) => {
      const link = tagOf(c, 'link') || tagOf(c, 'guid');
      const lm = link.match(/blog\.naver\.com\/([^/?#]+)\/(\d+)/);
      return {
        title: tagOf(c, 'title'),
        link: lm ? `https://blog.naver.com/${lm[1]}/${lm[2]}` : link,
        logNo: lm ? lm[2] : '',
        pubDate: tagOf(c, 'pubDate'),
        category: tagOf(c, 'category'),
      };
    }).filter((x) => x.logNo);
    // 최근 글 본문 통계(순차)
    for (let i = 0; i < Math.min(bodies, items.length); i++) {
      try {
        const h = await fetch(`https://m.blog.naver.com/${blogId}/${items[i].logNo}`, { headers: BLOG_UA }).then((r) => r.text());
        const s = bodyStats(h);
        if (s) Object.assign(items[i], s);
      } catch { /* 본문 실패 → 해당 글은 통계 없음("확인 불가") */ }
      await sleepMs(300);
    }
    res.json({ ok: true, blogId, items, rssCount: items.length, elapsedMs: Date.now() - t0 });
  } catch (e) {
    res.status(500).json({ error: e.message || 'blog-profile failed' });
  }
});

// 수집 실패 현황: failures.log 최근분 + 두 배치의 마지막 "완료" 요약 라인.
// 대시보드 배너용 — 서버에 직접 안 들어가도 실패를 볼 수 있게.
app.get('/failures', (req, res) => {
  const LOG_DIR = '/var/log/blog-rank-scraper';
  // 큰 로그는 꼬리만 읽는다(최대 64KB)
  const readTail = (p, max = 65536) => {
    try {
      const st = fs.statSync(p);
      const len = Math.min(max, st.size);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(p, 'r');
      fs.readSync(fd, buf, 0, len, st.size - len);
      fs.closeSync(fd);
      return buf.toString('utf8');
    } catch { return ''; }
  };
  const lastMatch = (txt, pat) => {
    const ls = txt.split('\n').filter((l) => l.includes(pat));
    return ls.length ? ls[ls.length - 1] : null;
  };
  try {
    const failures = readTail(`${LOG_DIR}/failures.log`).split('\n').filter(Boolean).slice(-80);
    // 오늘 0곳 보류된 키워드 전체 목록(꼬리 80줄 제한을 받지 않는 별도 파일)
    const kstToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date());
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? req.query.date : kstToday;
    let held = { date, keywords: [] };
    try { held = JSON.parse(fs.readFileSync(`${LOG_DIR}/held-${date}.json`, 'utf8')); } catch {}
    res.json({
      ok: true,
      failures,
      held,
      // 보류와 미수집은 성격이 다르다(응답 없음 vs 차례가 오지 않음) → 건수를 따로 내려준다.
      heldCount: Array.isArray(held.keywords) ? held.keywords.length : 0,
      notRunCount: Array.isArray(held.notRun) ? held.notRun.length : (held.remaining || 0),
      lastPlace: lastMatch(readTail(`${LOG_DIR}/place-collect.log`), '완료 —'),
      lastBlog: lastMatch(readTail(`${LOG_DIR}/collect.log`), '완료 —'),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

async function shutdown(signal) {
  console.log(`Received ${signal}, shutting down...`);
  await closeBrowser();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

await initBrowser();
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Listening on :${PORT}`);
  placeJobs.start();
});
