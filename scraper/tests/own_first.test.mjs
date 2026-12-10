// 플레이스 수집 A안(2026-12-04 승인) 시험 — 네이버에 요청하지 않는다. 127.0.0.1 모의 서버만 쓴다.
//   node scraper/tests/own_first.test.mjs      (playwright 가 설치된 곳 = 서버에서)
//
// 확인:
//   ① 페이지가 스스로 받은 100곳을 쓰고, 101위·201위부터 100곳씩 2번만 직접 요청한다(300곳 = 직접 2건).
//   ② '신규 오픈' 모듈 응답은 순위에 섞이지 않는다(10/30~11/09 오염 재발 방지).
//   ③ 2쪽이 빈 목록/HTTP 429 로 끊기면 거기서 멈추고(빈 쪽 1번), 받은 수·상태코드·전체 수를 기록한다.
//   ④ 목록이 원래 짧으면(전체 83곳) 직접 요청 0건.
//   ⑤ 페이지 자체 응답이 늦으면(8초 초과) start=1 부터 직접 받는다.
//   ⑥ 광고 항목은 빠진다.
import http from 'http';

let hits = [];   // 직접/페이지 요청 기록 { kw, start, display, ua }
const mkItems = (from, n, prefix = 'p') => Array.from({ length: n }, (_, i) => ({ id: `${prefix}${from + i}`, name: `매장${from + i}`, category: '한식', visitorReviewCount: '10', blogCafeReviewCount: '3', saveCount: '1,000+' }));

function scenario(kw) {
  if (kw.includes('짧은')) return { total: 83 };
  return { total: 5000, cutAfter: kw.includes('끊김') ? 100 : null, errAfter: kw.includes('오류') ? 100 : null, slow: kw.includes('느린') };
}

const html = (kw) => `<!doctype html><html><body><div style="height:3000px">list</div><script>
const G = location.origin + '/api.place.naver.com/graphql';
const Q = 'query x { restaurants { businesses { total items { id } } } }';
fetch(G, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([{ operationName: 'getOpeningRestaurants', variables: { input: { query: ${JSON.stringify(kw)}, start: 1, display: 9, filterOpening: 'true' } }, query: Q }]) });
setTimeout(() => fetch(G, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify([{ operationName: 'getRestaurants', variables: { input: { query: ${JSON.stringify(kw)}, start: 1, display: 100 } }, query: Q }]) }), 100);
</script></body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.endsWith('/list')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(html(u.searchParams.get('query'))); }
  if (u.pathname.includes('/api.place.naver.com/graphql')) {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', async () => {
      const arr = JSON.parse(b);
      const out = [];
      let status = 200;
      for (const op of arr) {
        const inp = op.variables.input;
        const sc = scenario(inp.query);
        if (op.operationName === 'getOpeningRestaurants') { out.push({ data: { openingRestaurants: { businesses: { total: 40, items: mkItems(1, 9, 'open') } } } }); continue; }
        hits.push({ kw: inp.query, start: inp.start, display: inp.display, own: !req.headers['x-direct'] && hits.filter((h) => h.kw === inp.query).length === 0 });
        if (sc.slow && inp.start === 1 && hits.filter((h) => h.kw === inp.query).length === 1) await new Promise((r) => setTimeout(r, 20000));
        if (sc.errAfter && inp.start > sc.errAfter) { status = 429; out.push({ errors: [{ message: 'too many' }] }); continue; }
        const end = Math.min(sc.total, inp.start + inp.display - 1, sc.cutAfter && inp.start > sc.cutAfter ? 0 : Infinity);
        const n = Math.max(0, end - inp.start + 1);
        out.push({ data: { restaurants: { businesses: { total: sc.total, items: mkItems(inp.start, n) }, adBusinesses: { total: 2, items: mkItems(1, 2, 'ad').map((x) => ({ ...x, isAd: true })) }, filtersInfo: { filters: [{ items: [{ id: 'f1' }] }] } } } });
      }
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
process.env.PLACE_LIST_BASE = `http://127.0.0.1:${server.address().port}`;
process.env.PLACE_SHAPE_LOG = '/tmp/own_first_shape.jsonl';
const { scrapePlaceSearchDetailed } = await import('../src/placeSearch.js');
const { closeBrowser } = await import('../src/scraper.js');

let fail = 0;
const check = (c, m) => { if (!c) fail++; console.log(`  ${c ? '✅' : '❌'} ${m}`); };
const run = async (kw, count = 300) => { hits = []; const r = await scrapePlaceSearchDetailed(kw, count); return { ...r, hits: hits.slice() }; };
const pg = (m) => m.pages.map((p) => `${p.src}@${p.start}x${p.display}:${p.status}/${p.got}`).join(' ');

console.log('■ ① 정상 300곳');
{ const r = await run('강남 맛집');
  check(r.items.length === 300, `300곳 (${r.items.length})`);
  check(r.items[0].placeId === 'p1' && r.items[299].placeId === 'p300' && r.items[150].rank === 151, '순위 1~300 빈틈 없음');
  const direct = r.hits.slice(1);
  check(direct.length === 2 && direct[0].start === 101 && direct[1].start === 201 && direct.every((h) => h.display === 100), `직접 요청 2건(101·201, 100곳씩) — 실제 ${direct.map((h) => h.start + 'x' + h.display).join(',')}`);
  check(r.meta.own && r.meta.total === 5000 && r.meta.cut === false, `기록: 자체 응답 사용·전체 5000·끊김 아님 (${pg(r.meta)})`);
  check(!r.items.some((x) => /^open|^ad/.test(x.placeId)), '② 신규 오픈·광고 항목 섞이지 않음');
  check(r.meta.op === 'getRestaurants' && r.meta.listOk === true, `기록: 쓴 연산자 이름·허용 판정(op=${r.meta.op}, listOk=${r.meta.listOk}) — 오픈 op 가 먼저 와도 목록 op`);
}
console.log('\n■ ④-2 원래 짧은 목록 = 완전한 목록 판정 재료(받은 수 = 전체 수, 허용 op)');
{ const { isCompleteAllowlisted } = await import('../../api/_lib/listComplete.js');
  const r = await run('짧은 맛집');
  check(isCompleteAllowlisted({ total: r.meta.total, op: r.meta.op, listOk: r.meta.listOk, pages: r.meta.pages }, r.items.length), `83곳 = 전체 83 → 완전한 목록 (${pg(r.meta)})`);
  const c = await run('끊김 맛집');
  check(!isCompleteAllowlisted({ total: c.meta.total, op: c.meta.op, listOk: c.meta.listOk, pages: c.meta.pages }, c.items.length), '끊긴 목록 → 완전한 목록 아님');
}
console.log('\n■ ③ 2쪽부터 빈 목록(끊김)');
{ const r = await run('끊김 맛집');
  check(r.items.length === 100, `100곳에서 멈춤 (${r.items.length})`);
  check(r.hits.length === 2, `직접 요청 1건(빈 쪽 1번에 중단) — 실제 ${r.hits.length - 1}`);
  check(r.meta.cut === true && r.meta.pages[1].status === 200 && r.meta.pages[1].got === 0, `기록: 끊김·HTTP 200·0곳 (${pg(r.meta)})`);
}
console.log('\n■ ③ 2쪽 HTTP 429');
{ const r = await run('오류 맛집');
  check(r.items.length === 100 && r.meta.pages[1].status === 429 && r.meta.cut === true, `100곳·429 기록·끊김 (${pg(r.meta)})`);
}
console.log('\n■ ④ 원래 짧은 목록(83곳)');
{ const r = await run('짧은 맛집');
  check(r.items.length === 83 && r.hits.length === 1 && r.meta.cut === false, `83곳·직접 요청 0건·끊김 아님 (${pg(r.meta)})`);
}
console.log('\n■ 즉시 조회(count=50)는 직접 요청 없음');
{ const r = await run('강남 맛집', 50);
  check(r.items.length === 50 && r.hits.length === 1, `50곳·직접 요청 0건 (${pg(r.meta)})`);
}
console.log('\n■ ⑤ 자체 응답이 늦을 때(20초 — 대기 한도 8초를 확실히 넘김)');
{ const r = await run('느린 맛집');
  check(r.items.length === 300 && r.meta.pages[0].note === '응답 대기 초과', `start=1부터 직접 받아 300곳 (${pg(r.meta)})`);
}
await closeBrowser().catch(() => {});
server.close();
console.log(`\n=== ${fail ? fail + '건 실패' : '전부 통과'} ===`);
process.exit(fail ? 1 : 0);
