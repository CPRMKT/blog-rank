// api/db.js
import { isCompleteAllowlisted } from './_lib/listComplete.js';
import * as placeJobs from './_lib/placeJobs.js';
import * as saveFail from './_lib/saveFail.js';

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-cron-secret');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const SUPABASE_URL = process.env.SUPABASE_URL;
  const SERVICE_KEY = process.env.SUPABASE_SECRET_KEY;
  const ANON_KEY = process.env.SUPABASE_ANON_KEY;
  const { action, data } = req.body || {};

  // 인증 모드: 크론 시크릿 or 사용자 세션 토큰. 둘 다 없으면 차단.
  const cronSecret = (req.headers['x-cron-secret'] || '').toString();
  const isCron = !!process.env.CRON_SECRET && cronSecret === process.env.CRON_SECRET;
  const authHeader = (req.headers['authorization'] || req.headers['Authorization'] || '').toString();
  const userToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  // 임베드 조회는 토큰 하나로만 호출된다(아래 embed_data에서 토큰을 직접 검증한다).
  // 토큰이 유효해도 그 매장의 읽기 전용 데이터 말고는 아무것도 할 수 없다.
  const TOKEN_ONLY_ACTIONS = new Set(['embed_data']);
  if (!isCron && !userToken && !TOKEN_ONLY_ACTIONS.has(action)) return res.status(401).json({ ok: false, error: '인증이 필요합니다. 다시 로그인해 주세요.' });
  if (String(action || '').startsWith('embed_')) res.setHeader('Cache-Control', 'no-store, max-age=0');

  // 계정분리 제외(공용 레거시: 포스팅 순위 조회)는 service_role로.
  const SHARED_ACTIONS = new Set(['save_blogs', 'get_blogs', 'save_posts', 'save_rank', 'get_rank_history']);
  // 임베드: 토큰 테이블은 service_role 전용이고, 조회도 토큰으로 특정된 매장 것만 돌려준다.
  const useServiceRole = isCron || SHARED_ACTIONS.has(action) || String(action || '').startsWith('embed_');
  // 사용자 모드: anon key + 사용자 JWT → PostgREST가 RLS(owner_id=auth.uid())로 자동 격리.
  //             insert owner_id는 컬럼 default auth.uid()가 채움(직접 지정 안 함).
  // 크론 모드: service_role(RLS 우회) + owner_id 직접 지정.
  const apikey = useServiceRole ? SERVICE_KEY : ANON_KEY;
  const authz = useServiceRole ? SERVICE_KEY : userToken;
  const cronOwner = isCron && data ? data.owner_id : undefined; // 크론이 저장 시 지정하는 소유자

  const supaFetch = (path, options = {}) =>
    fetch(`${SUPABASE_URL}/rest/v1${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'apikey': apikey,
        'Authorization': `Bearer ${authz}`,
        'Prefer': 'return=representation',
        ...options.headers,
      },
    }).then(async r => {
      const text = await r.text();
      let json;

      try { json = JSON.parse(text); } catch { json = text; }
      if (!r.ok) throw new Error(json?.message || json?.error || `HTTP ${r.status}: ${text}`);
      return json;
    });

  // 즉시 조회 대기열(place_check_jobs)은 service_role 전용 표다. 사용자 요청이면 매장 소유를 먼저 확인한 뒤에만 쓴다.
  const svcFetch = (path, options = {}) =>
    fetch(`${SUPABASE_URL}/rest/v1${path}`, {
      ...options,
      headers: { 'Content-Type': 'application/json', apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, Prefer: 'return=representation', ...options.headers },
    }).then(async (r) => {
      const text = await r.text();
      let json; try { json = JSON.parse(text); } catch { json = text; }
      if (!r.ok) throw new Error(json?.message || json?.error || `HTTP ${r.status}: ${text}`);
      return json;
    });
  // 매장 확인: 크론이면 그대로, 사용자면 RLS(본인 매장만 보임)로 확인한다.
  const ownStore = async (sid) => {
    const id = parseInt(sid, 10);
    if (!id) return null;
    const rows = await (isCron ? svcFetch : supaFetch)(`/stores?id=eq.${id}&select=id,owner_id,place_id`).catch(() => []);
    return Array.isArray(rows) && rows[0] ? rows[0] : null;
  };

  // Supabase는 한 요청에 1,000행까지만 돌려주고 **잘렸다는 표시를 하지 않는다**.
  // 31일치 300위 키워드는 9,000행이라, 그냥 받으면 최근 3~12일치만 받고도 다 받은 줄 안다
  // (2026-11-14 확인: "부산 사직 맛집" 46일 요청 → 12일치 1,000행만 돌아옴).
  // 많이 나올 수 있는 조회는 전부 이 함수로 끝까지 받는다.
  const supaFetchAll = async (path, pageSize = 1000, maxRows = 60000) => {
    const out = [];
    for (let off = 0; off < maxRows; off += pageSize) {
      const sep = path.includes('?') ? '&' : '?';
      const rows = await supaFetch(`${path}${sep}limit=${pageSize}&offset=${off}`);
      if (!Array.isArray(rows) || !rows.length) break;
      out.push(...rows);
      if (rows.length < pageSize) break;
    }
    return out;
  };

  try {
    // 기존 액션 (포스팅 순위 조회)
    if (action === 'save_blogs') {
      const result = await supaFetch('/blogs', { method: 'POST', body: JSON.stringify(data.blogs), headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' } });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'get_blogs') {
      const result = await supaFetch('/blogs?order=created_at.asc');
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'save_posts') {
      const result = await supaFetch('/posts', { method: 'POST', body: JSON.stringify(data.posts), headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' } });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'save_rank') {
      const result = await supaFetch('/rank_history', { method: 'POST', body: JSON.stringify(data) });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'get_rank_history') {
      const encoded = encodeURIComponent(data.post_url);
      const result = await supaFetch(`/rank_history?post_url=eq.${encoded}&order=checked_at.desc&limit=30`);
      return res.status(200).json({ ok: true, result });
    }

    // 매장 CRUD
    if (action === 'list_stores') {
      const result = await supaFetch('/stores?order=created_at.desc');
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    if (action === 'create_store') {
      // 탭별 소속 플래그: in_blog(매장 블로그 순위) / in_place(플레이스 순위 추적)
      const inBlog = data.in_blog !== false;   // 기본 true (블로그/키워드제안 탭)
      const inPlace = data.in_place === true;   // 기본 false
      // 같은 place_id가 이미 있으면 새로 만들지 않고 해당 탭 플래그만 켠다(중복 방지·병합)
      const existing = await supaFetch(`/stores?place_id=eq.${encodeURIComponent(data.place_id)}&select=id,in_blog,in_place`);
      if (Array.isArray(existing) && existing.length) {
        const cur = existing[0];
        const patch = {};
        if (inBlog && cur.in_blog === false) patch.in_blog = true;
        if (inPlace && cur.in_place === false) patch.in_place = true;
        let result = existing;
        if (Object.keys(patch).length) {
          result = await supaFetch(`/stores?id=eq.${cur.id}`, { method: 'PATCH', body: JSON.stringify(patch) });
        }
        return res.status(200).json({ ok: true, result, merged: true });
      }
      const result = await supaFetch('/stores', {
        method: 'POST',
        body: JSON.stringify({
          place_id: data.place_id,
          name: data.name,
          place_url: data.place_url,
          category: data.category || null,
          address: data.address || null,
          phone: data.phone || null,
          in_blog: inBlog,
          in_place: inPlace,
        }),
      });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'delete_store') {
      await supaFetch(`/stores?id=eq.${data.store_id}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true });
    }
    // 탭에서 매장 제거: 해당 탭 플래그만 내리고, 다른 탭에도 없으면 완전 삭제(연결 데이터 포함)
    if (action === 'remove_store_from_tab') {
      const col = data.tab === 'place' ? 'in_place' : 'in_blog';
      const other = data.tab === 'place' ? 'in_blog' : 'in_place';
      const rows = await supaFetch(`/stores?id=eq.${data.store_id}&select=in_blog,in_place`);
      const s = Array.isArray(rows) && rows[0] ? rows[0] : null;
      if (!s) return res.status(200).json({ ok: true, deleted: true });
      if (s[other] === false) {
        await supaFetch(`/stores?id=eq.${data.store_id}`, { method: 'DELETE' });
        return res.status(200).json({ ok: true, deleted: true });
      }
      await supaFetch(`/stores?id=eq.${data.store_id}`, { method: 'PATCH', body: JSON.stringify({ [col]: false }) });
      return res.status(200).json({ ok: true, deleted: false });
    }

    // 매장 키워드
    if (action === 'list_store_keywords') {
      const result = await supaFetch(`/store_keywords?store_id=eq.${data.store_id}&order=created_at.asc`);
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    if (action === 'add_store_keyword') {
      const result = await supaFetch('/store_keywords', {
        method: 'POST',
        body: JSON.stringify({ store_id: data.store_id, keyword: data.keyword }),
      });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'delete_store_keyword') {
      await supaFetch(`/store_keywords?store_id=eq.${data.store_id}&keyword=eq.${encodeURIComponent(data.keyword)}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true });
    }

    // 매장 블로그 포스트 캐시
    if (action === 'get_store_blog_posts') {
      const [posts, fetchMeta] = await Promise.all([
        supaFetch(`/store_blog_posts?store_id=eq.${data.store_id}`),
        supaFetch(`/store_place_fetches?store_id=eq.${data.store_id}&limit=1`),
      ]);
      return res.status(200).json({ ok: true, posts: Array.isArray(posts) ? posts : [], fetch_meta: Array.isArray(fetchMeta) ? fetchMeta[0] || null : null });
    }
    if (action === 'save_store_blog_posts') {
      try { await supaFetch(`/store_blog_posts?store_id=eq.${data.store_id}`, { method: 'DELETE' }); } catch {}
      if (data.posts && data.posts.length > 0) {
        await supaFetch('/store_blog_posts', { method: 'POST', body: JSON.stringify(data.posts.map(p => ({ store_id: data.store_id, blog_url: p.blog_url, blog_id: p.blog_id || null, post_id: p.post_id || null, title: p.title || null }))) });
      }
      try { await supaFetch(`/store_place_fetches?store_id=eq.${data.store_id}`, { method: 'DELETE' }); } catch {}
      await supaFetch('/store_place_fetches', { method: 'POST', body: JSON.stringify({ store_id: data.store_id, fetched_at: new Date().toISOString(), post_count: data.posts?.length || 0, success: data.success !== false, error_msg: data.error_msg || null }) });
      return res.status(200).json({ ok: true });
    }

    // 매장 순위
    if (action === 'get_store_rankings') {
      const days = data.days || 31;
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const result = await supaFetchAll(`/store_rankings?store_id=eq.${data.store_id}&checked_date=gte.${since}&order=checked_date.desc`);
      return res.status(200).json({ ok: true, result });
    }

    // ===== 플레이스 키워드 분석 =====
    // 추적 키워드 목록
    if (action === 'list_place_keywords') {
      const result = await supaFetch('/place_keywords?order=created_at.asc');
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    if (action === 'add_place_keyword') {
      // 2026-11-16: 키워드에 '카페/브런치' 같은 단어가 있다는 이유로 막지 않는다.
      // 실제로 목록 페이지가 열리지 않는 경우만 스크래퍼가 LIST_PAGE_UNAVAILABLE로 알린다.
      const result = await supaFetch('/place_keywords', {
        method: 'POST',
        body: JSON.stringify({ keyword: data.keyword }),
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'delete_place_keyword') {
      await supaFetch(`/place_keywords?keyword=eq.${encodeURIComponent(data.keyword)}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true });
    }

    // 플레이스 순위 스냅샷 저장(하루치, 키워드별) — 기존 같은 날짜 삭제 후 일괄 삽입
    // ── 원자적 저장: DB 함수 1회 호출 = 삭제+삽입 단일 트랜잭션(왕복 1회, 삽입 실패 시 삭제도 롤백) ──
    // sql/2026-09-18_atomic_save.sql. 2026-09-18 속도·롤백·회귀 검증 후 기존 delete+insert 경로를 이걸로 교체.
    // (_v2 이름은 호환용 별칭)
    if (action === 'save_place_rankings' || action === 'save_place_rankings_v2') {
      // 2026-11-21 삭제 가드 이후 사용자 권한으로는 이 저장(그날 행 삭제 → 삽입)이 불가능하다(place_rankings DELETE 회수, 가드 유지).
      // 화면은 2026-12-16부터 즉시 조회 대기열(place_check_enqueue)을 쓴다. 옛 화면이 부르면 권한 오류 대신 이유를 분명히 돌려준다.
      if (!isCron) {
        const pf = { key: 'user-save-place', cause: '플레이스 순위는 수집 서버 대기열로만 저장됩니다(화면을 새로고침해 주세요)' };
        await saveFail.report(pf, action);
        return res.status(200).json({ ok: false, permanent: true, cause: `저장 실패 — ${pf.cause}`, error: pf.cause });
      }
      const checkedDate = data.checked_date || new Date().toISOString().slice(0, 10);
      const rows = (data.rows || []).map((r) => ({
        rank: r.rank,
        place_id: String(r.placeId || r.place_id || ''),
        name: r.name || null,
        category: r.category || null,
        visitor_reviews: r.visitorReviews ?? r.visitor_reviews ?? null,
        blog_reviews: r.blogReviews ?? r.blog_reviews ?? null,
        saves: r.saves ?? r.save ?? null,
      }));
      // keep_longer(크론 전용, 2026-12-04 승인): 같은 날 이미 더 긴 목록이 있으면 짧은 목록으로 덮어쓰지 않는다.
      // 네이버가 2쪽 이상을 안 줘서 저녁 회차가 50곳만 받으면, 아침에 받은 300곳이 지워지던 것을 막는다.
      // 기존 길이 = 그날 최대 순위(순위는 1부터 빈틈 없이 저장된다). 0곳 저장은 원래 수집기가 보류하므로 여기 오지 않는다.
      if (data.keep_longer && isCron && rows.length > 0) {
        const ownerQ = cronOwner ? `&owner_id=eq.${encodeURIComponent(cronOwner)}` : '';
        const ex = await supaFetch(`/place_rankings?keyword=eq.${encodeURIComponent(data.keyword)}&checked_date=eq.${checkedDate}${ownerQ}&select=rank&order=rank.desc&limit=1`);
        const existing = Array.isArray(ex) && ex.length ? Number(ex[0].rank) || 0 : 0;
        let mismatch = null;
        // 2026-12-11 승인: 허용 목록 응답이면서 받은 수 = 네이버 전체 수인 "완전한 목록"이면 비교 없이 그대로 저장
        // (짧은 목록에서 한 곳이 빠졌을 뿐인데 '오염 의심'으로 걸리던 오경보 방지). 판정은 _lib/listComplete.js.
        const complete = isCompleteAllowlisted(data.list_meta, rows.length);
        if (existing > rows.length && !complete) {
          // 일관성 확인(2026-12-05 지시): 두 목록의 상위 k곳(k=min(5, 이번 목록 길이))이 60% 미만 겹치면 오염 의심.
          // 그때는 긴 목록을 고집하지 않고, 수집기 가드를 통과한 이번 목록을 저장한다(예전 덮어쓰기와 같은 동작).
          const k = Math.min(5, rows.length);
          const exTop = await supaFetch(`/place_rankings?keyword=eq.${encodeURIComponent(data.keyword)}&checked_date=eq.${checkedDate}${ownerQ}&rank=lte.${k}&select=place_id`);
          const exSet = new Set((Array.isArray(exTop) ? exTop : []).map((r) => String(r.place_id)));
          const overlap = rows.filter((r) => r.rank <= k && exSet.has(r.place_id)).length;
          if (overlap * 5 >= k * 3) {
            return res.status(200).json({ ok: true, saved: 0, kept: 'existing', existing, incoming: rows.length, top_overlap: overlap, top_k: k });
          }
          mismatch = { top_overlap: overlap, top_k: k };
        }
        const saved2 = await supaFetch('/rpc/save_place_rankings_atomic', {
          method: 'POST',
          body: JSON.stringify({ p_keyword: data.keyword, p_checked_date: checkedDate, p_owner: cronOwner || null, p_rows: rows }),
        });
        // 네이버 전체 개수(total) 기록(2026-12-05 승인): 새 표 place_keyword_days 에만 쓴다(place_rankings 는 그대로).
        // 저장한 목록과 짝이 맞도록 '이번 목록을 저장한 경우'에만 쓴다(기존 목록을 유지했으면 아침 기록이 그대로 맞다).
        // 표가 없거나 실패해도 순위 저장에는 영향이 없다(결과에 meta_saved 만 남김).
        let metaSaved = null;
        const lm = data.list_meta;
        if (lm && typeof lm === 'object' && cronOwner) {
          try {
            const toInt = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
            const pages = Array.isArray(lm.pages) ? lm.pages.slice(0, 8).map((p) => ({ s: toInt(p.start), st: toInt(p.status), g: toInt(p.got), src: p.src === 'own' ? 'own' : 'direct' })) : null;
            await supaFetch('/place_keyword_days?on_conflict=owner_id,keyword,checked_date', {
              method: 'POST',
              headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
              body: JSON.stringify([{ owner_id: cronOwner, keyword: data.keyword, checked_date: checkedDate, got: rows.length, total: toInt(lm.total), run: ['am', 'pm', 'manual'].includes(lm.run) ? lm.run : null, pages, updated_at: new Date().toISOString() }]),
            });
            metaSaved = true;
          } catch (e) { metaSaved = false; }
        }
        return res.status(200).json({ ok: true, saved: typeof saved2 === 'number' ? saved2 : rows.length, atomic: true, kept: 'new', existing, incoming: rows.length, ...(complete && existing > rows.length ? { complete: true } : {}), ...(mismatch ? { reason: 'top_mismatch', ...mismatch } : {}), ...(metaSaved === null ? {} : { meta_saved: metaSaved }) });
      }
      const saved = await supaFetch('/rpc/save_place_rankings_atomic', {
        method: 'POST',
        body: JSON.stringify({ p_keyword: data.keyword, p_checked_date: checkedDate, p_owner: cronOwner || null, p_rows: rows }),
      });
      return res.status(200).json({ ok: true, saved: typeof saved === 'number' ? saved : rows.length, atomic: true });
    }
    if (action === 'save_store_ranking' || action === 'save_store_ranking_v2') {
      const row = { rank: data.rank, matched_blog_url: data.matched_blog_url || null, matched_title: data.matched_title || null, search_volume: data.search_volume || null, matches: Array.isArray(data.matches) ? data.matches : null };
      await supaFetch('/rpc/save_store_ranking_atomic', {
        method: 'POST',
        body: JSON.stringify({ p_store_id: data.store_id, p_keyword: data.keyword, p_checked_date: data.checked_date || new Date().toISOString().slice(0, 10), p_owner: cronOwner || null, p_row: row }),
      });
      return res.status(200).json({ ok: true, atomic: true });
    }

    // ===== 매장 중심 플레이스 순위 추적 =====
    // 매장별 추적 키워드 목록
    if (action === 'list_store_place_keywords') {
      const result = await supaFetch(`/store_place_keywords?store_id=eq.${data.store_id}&order=created_at.asc`);
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    // ===== 블로그 ↔ 플레이스 키워드 양방향 연동 =====
    // 한쪽 탭에 (매장, 키워드)를 등록하면 반대쪽에도 같이 등록한다.
    // 일부러 트랜잭션(RPC)으로 묶지 않는다 — "한쪽이 실패해도 다른 쪽은 유지하고
    // 실패한 쪽만 재시도 대기로 표시"가 요구사항이라, 전부 되돌리면 오히려 어긋난다.
    if (action === 'add_linked_keyword') {
      const BLOG_MAX = 40, PLACE_MAX = 40;   // 두 탭 한도를 같게(2026-11-09)
      // 2026-11-16: 키워드 단어로 미리 막던 규칙을 뺐다. "해운대 브런치"(피자·파스타 하는
      // 식당)가 '브런치'라는 단어 때문에 거부됐다. 지원 여부는 실제 조회 결과로 판단한다
      // — 목록 페이지가 안 열리면 스크래퍼가 LIST_PAGE_UNAVAILABLE 에러를 올리고,
      // 화면이 그때 "업종 미지원" 문구를 띄운다. 등록 자체는 막지 않는다.
      const storeId = data.store_id;
      const keyword = String(data.keyword || '').trim();
      const origin = data.origin === 'place' ? 'place' : 'blog';   // 사용자가 실제로 등록한 쪽
      if (!storeId || !keyword) return res.status(200).json({ ok: false, error: '매장과 키워드가 필요합니다' });

      // 앞뒤 공백 제거 + 연속 공백 1개 + 소문자까지만 비교한다.
      // 공백을 완전히 지우면 "울산 신정동 밥집"과 "울산신정동밥집"이 한 키워드로 뭉쳐
      // 일부러 따로 추적하던 키워드가 조용히 누락된다(네이버는 띄어쓰기가 다르면 다른 검색).
      const norm = (x) => String(x || '').trim().toLowerCase().split(/\s+/).join(' ');
      const nk = norm(keyword);

      const [bRows, pRows] = await Promise.all([
        supaFetch(`/store_keywords?store_id=eq.${storeId}&select=keyword`).catch(() => []),
        supaFetch(`/store_place_keywords?store_id=eq.${storeId}&select=keyword`).catch(() => []),
      ]);
      const blogKws = (Array.isArray(bRows) ? bRows : []).map((r) => r.keyword).filter(Boolean);
      const placeKws = (Array.isArray(pRows) ? pRows : []).map((r) => r.keyword).filter(Boolean);
      const hasBlog = blogKws.some((k) => norm(k) === nk);
      const hasPlace = placeKws.some((k) => norm(k) === nk);

      const out = { blog: hasBlog ? 'exists' : null, place: hasPlace ? 'exists' : null };

      // 2026-12-05: 크론(05:30·05:40 백필)은 service key로 넣어 owner_id 기본값(auth.uid())이
      // null이 됐다 → 11/09~11/25에 소유자 없는 키워드 372행(블로그 118·플레이스 254)이 생겨
      // 화면(RLS)에 안 보이고 플레이스는 수집도 안 됐다. 크론이면 매장 소유자를 직접 넣고,
      // 소유자를 못 찾으면 아무것도 넣지 않는다. 회원이 직접 부를 때는 지금처럼 auth.uid().
      let insOwner;
      if (isCron) {
        const st = await supaFetch(`/stores?id=eq.${storeId}&select=owner_id`).catch(() => []);
        insOwner = Array.isArray(st) && st[0] ? st[0].owner_id : null;
        if (!insOwner) return res.status(200).json({ ok: false, error: 'no_owner: 매장 소유자를 찾지 못해 넣지 않았습니다' });
      }
      const withOwner = (o) => (insOwner ? { ...o, owner_id: insOwner } : o);
      let placeOwner = null;   // 플레이스 키워드가 새로 들어가면 그 소유자로 즉시 조회를 건다(2026-12-16)

      const addBlog = async () => {
        if (hasBlog) return;
        if (blogKws.length >= BLOG_MAX) { out.blog = `limit:${BLOG_MAX}`; return; }
        await supaFetch('/store_keywords', { method: 'POST', body: JSON.stringify(withOwner({ store_id: storeId, keyword })) });
        out.blog = 'added';
      };
      const addPlace = async () => {
        if (hasPlace || out.place === 'unsupported') return;
        if (placeKws.length >= PLACE_MAX) { out.place = `limit:${PLACE_MAX}`; return; }
        const ins = await supaFetch('/store_place_keywords', {
          method: 'POST',
          body: JSON.stringify(withOwner({ store_id: storeId, keyword })),
          headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
        });
        out.place = 'added';
        placeOwner = (Array.isArray(ins) && ins[0] && ins[0].owner_id) || insOwner || null;
      };

      // 사용자가 등록한 쪽을 먼저 확정한다. 이쪽이 실패하면 등록 자체가 실패다.
      try {
        if (origin === 'blog') await addBlog(); else await addPlace();
      } catch (e) {
        const pf = saveFail.classify(e.message);
        if (pf) await saveFail.report(pf, action);
        return res.status(200).json({ ok: false, error: String(e.message || e).slice(0, 120), ...(pf ? { permanent: true, cause: `저장 실패 — ${pf.cause}` } : {}) });
      }
      // 반대쪽은 실패해도 등록을 되돌리지 않고 "연동 실패"로만 알린다.
      let linkError = null;
      try {
        if (origin === 'blog') await addPlace(); else await addBlog();
      } catch (e) {
        linkError = String(e.message || e).slice(0, 120);
        out[origin === 'blog' ? 'place' : 'blog'] = 'failed';
      }

      // 상대 탭에 매장이 없으면 키워드를 넣어도 화면에 안 보인다 → 그 탭 소속 플래그를 켠다.
      try {
        const patch = {};
        if (out.blog === 'added') patch.in_blog = true;
        if (out.place === 'added') patch.in_place = true;
        if (Object.keys(patch).length) {
          await supaFetch(`/stores?id=eq.${storeId}`, { method: 'PATCH', body: JSON.stringify(patch) });
        }
      } catch (e) { /* 플래그 실패는 등록을 막지 않는다 */ }

      // 2026-12-16 대표 결정: 등록 즉시 조회. 수집 서버 대기열에 넣는다(실패해도 등록은 그대로 — 다음 회차가 채운다).
      if (out.place === 'added') {
        try {
          const q = await placeJobs.enqueue(svcFetch, { storeId, items: [{ keyword, owner_id: placeOwner }], source: 'register' });
          out.place_job = q.queued.length ? 'queued' : ((q.skipped[0] && q.skipped[0].reason) || 'skipped');
        } catch (e) { out.place_job = 'error'; }
      }

      return res.status(200).json({ ok: true, result: out, link_error: linkError });
    }

    // ===== 플레이스 순위 즉시 조회 대기열(2026-12-16) =====
    // 화면: ⟳(refresh)·지금 수집(bulk)·재진입 이어하기(resume). keywords 가 없으면 그 매장 키워드 전부.
    if (action === 'place_check_enqueue') {
      const st = await ownStore(data.store_id);
      if (!st) return res.status(200).json({ ok: false, error: '매장을 찾을 수 없습니다.' });
      const src = ['refresh', 'bulk', 'resume', 'register', 'test'].includes(data.source) ? data.source : 'refresh';
      if (src === 'test' && !isCron) return res.status(403).json({ ok: false, error: '권한 없음' });
      const kwRows = await svcFetch(`/store_place_keywords?store_id=eq.${st.id}&select=keyword,owner_id`);
      const reg = new Map((Array.isArray(kwRows) ? kwRows : []).map((r) => [r.keyword, r.owner_id || st.owner_id]));
      const want = Array.isArray(data.keywords) && data.keywords.length ? data.keywords.map((k) => String(k).trim()) : [...reg.keys()];
      const items = [], skipped = [];
      for (const k of want.slice(0, 60)) { if (reg.has(k)) items.push({ keyword: k, owner_id: reg.get(k) }); else skipped.push({ keyword: k, reason: 'not_registered' }); }
      const q = await placeJobs.enqueue(svcFetch, { storeId: st.id, items, source: src });
      return res.status(200).json({ ok: true, queued: q.queued, skipped: [...skipped, ...q.skipped], kicked: !!q.kicked, limit: placeJobs.MANUAL_DAILY_LIMIT });
    }
    if (action === 'place_check_status') {
      const st = await ownStore(data.store_id);
      if (!st) return res.status(200).json({ ok: false, error: '매장을 찾을 수 없습니다.' });
      return res.status(200).json({ ok: true, ...(await placeJobs.status(svcFetch, st.id)) });
    }
    // 수집 서버 전용
    if (action === 'place_jobs_claim') {
      if (!isCron) return res.status(403).json({ ok: false, error: '권한 없음' });
      return res.status(200).json({ ok: true, ...(await placeJobs.claim(svcFetch)) });
    }
    if (action === 'place_jobs_finish') {
      if (!isCron) return res.status(403).json({ ok: false, error: '권한 없음' });
      await placeJobs.finish(svcFetch, data);
      return res.status(200).json({ ok: true });
    }

    if (action === 'add_store_place_keyword') {
      const result = await supaFetch('/store_place_keywords', {
        method: 'POST',
        body: JSON.stringify({ store_id: data.store_id, keyword: data.keyword }),
        headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      });
      return res.status(200).json({ ok: true, result });
    }
    if (action === 'delete_store_place_keyword') {
      await supaFetch(`/store_place_keywords?store_id=eq.${data.store_id}&keyword=eq.${encodeURIComponent(data.keyword)}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true });
    }
    // 크론용: 전 매장에서 추적 중인 distinct 키워드 목록
    if (action === 'list_all_store_place_keywords') {
      // 끝까지 받는다. 한 요청은 1,000행에서 조용히 끊기므로, 추적 키워드가 1,000개를
      // 넘는 순간 크론이 일부 키워드를 아예 수집하지 않게 된다(2026-11-16 점검).
      const result = await supaFetchAll('/store_place_keywords?select=keyword&order=id.asc');
      const kws = [...new Set((Array.isArray(result) ? result : []).map((r) => r.keyword).filter(Boolean))];
      return res.status(200).json({ ok: true, result: kws });
    }
    // 크론용: 전 계정의 플레이스 추적 (owner_id, keyword) 페어 — place_keywords + store_place_keywords 합집합
    if (action === 'list_all_place_tracking') {
      const [pk, spk] = await Promise.all([
        // 여기도 끝까지 받는다 — 잘리면 그 계정의 키워드가 수집 대상에서 조용히 빠진다.
        supaFetchAll('/place_keywords?select=owner_id,keyword&order=owner_id.asc,keyword.asc').catch(() => []),
        supaFetchAll('/store_place_keywords?select=owner_id,keyword&order=id.asc').catch(() => []),
      ]);
      const seen = new Set();
      const pairs = [];
      for (const r of [...(Array.isArray(pk) ? pk : []), ...(Array.isArray(spk) ? spk : [])]) {
        if (!r || !r.owner_id || !r.keyword) continue;
        const k = r.owner_id + ' ' + r.keyword;
        if (seen.has(k)) continue;
        seen.add(k);
        pairs.push({ owner_id: r.owner_id, keyword: r.keyword });
      }
      return res.status(200).json({ ok: true, result: pairs });
    }
    // 우리 매장 관점: 등록 키워드별 우리 매장 순위 이력(place_rankings에서 place_id 매칭 행만)
    if (action === 'get_store_place_rankings') {
      const days = data.days || 31;
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const pid = encodeURIComponent(String(data.place_id || ''));
      const kws = Array.isArray(data.keywords) ? data.keywords : [];
      if (!pid || kws.length === 0) return res.status(200).json({ ok: true, result: [] });
      const all = await Promise.all(
        kws.map((k) =>
          supaFetch(
            `/place_rankings?place_id=eq.${pid}&keyword=eq.${encodeURIComponent(k)}&checked_date=gte.${since}&order=checked_date.desc`
          ).catch(() => [])
        )
      );
      const result = all.flat().filter(Boolean);
      return res.status(200).json({ ok: true, result });
    }

    // 날짜 칸 구분용: 키워드별로 "그날 수집이 실제로 있었는지"를 돌려준다(rank 1 행 존재 여부).
    // 우리 매장 행이 없는 날이 '정상 미노출'인지 '수집 기록 없음'인지 화면에서 가릴 수 없어서 필요하다.
    // 0곳 응답으로 보류된 날도 저장 자체가 없으므로 "수집 기록 없음"으로 잡힌다(의도된 동작).
    if (action === 'get_place_collected_dates') {
      const days = data.days || 31;
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const kws = Array.isArray(data.keywords) ? data.keywords : [];
      if (kws.length === 0) return res.status(200).json({ ok: true, result: {} });
      // 2026-12-04: 끊긴 목록 표시용으로 50·100·…·250위와 그 다음 순위 행도 함께 받는다.
      // 그날 목록이 N위(50의 배수, 300 미만)에서 끝났으면 cut[키워드][날짜]=N → 화면은 '-' 대신 "N위 밖(확인 불가)".
      // (네이버는 50곳 단위로 주므로, 원래 짧은 목록은 50의 배수가 아닌 곳에서 끝난다. N곳짜리 진짜 목록이어도 "N위 밖"은 사실이다.)
      const B = [50, 100, 150, 200, 250];
      const RANKS = [1, ...B.flatMap((n) => [n, n + 1])].join(',');
      const all = await Promise.all(
        kws.map((k) =>
          supaFetchAll(
            `/place_rankings?keyword=eq.${encodeURIComponent(k)}&rank=in.(${RANKS})&checked_date=gte.${since}&select=checked_date,rank&order=checked_date.asc,rank.asc`
          ).catch(() => [])
        )
      );
      const out = {};
      const cut = {};
      kws.forEach((k, i) => {
        const rows = all[i] || [];
        out[k] = [...new Set(rows.filter((r) => r.rank === 1).map((r) => r.checked_date))];
        const has = {};
        for (const r of rows) (has[r.checked_date] ||= new Set()).add(r.rank);
        for (const d of out[k]) {
          const s = has[d];
          const n = B.filter((b) => s.has(b) && !s.has(b + 1)).pop();
          if (n) (cut[k] ||= {})[d] = n;
        }
      });
      return res.status(200).json({ ok: true, result: out, cut });
    }

    // 키워드의 최근 N일 순위 이력
    if (action === 'get_place_rankings') {
      const days = data.days || 31;
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const result = await supaFetchAll(
        `/place_rankings?keyword=eq.${encodeURIComponent(data.keyword)}&checked_date=gte.${since}&order=checked_date.desc,rank.asc`
      );
      return res.status(200).json({ ok: true, result });
    }

    // [관리] 오염 행 삭제 — '신규 오픈' 캡처 버그(2026-10-30~11-09)로 저장된 (키워드, 날짜) 쌍만 지운다.
    // 크론 시크릿 전용. dry=true면 세기만 한다. 날짜 하나당 DELETE 한 문장이라 그 날짜 안에서는 원자적이다.
    // PostgREST에는 여러 문장을 묶는 트랜잭션이 없으므로 '쌍 단위·날짜별 한 문장'이 가능한 최소 단위다.
    if (action === 'purge_place_rankings') {
      if (!isCron) return res.status(403).json({ ok: false, error: '관리 전용 액션입니다.' });
      // ───── 5중 방어 (2026-11-21) ─────
      // 2026-11-14 11:16/11:23 UTC, 이 액션을 `count: true`(코드에 없는 옵션)와 "추적 중인 전체
      // 키워드 목록" 으로 불러 10/26~11/10 16일치 133,140행을 지웠다. 모르는 옵션이 조용히 무시되고
      // 기본 동작이 삭제였던 것이 직접 원인이다. 백업·dry·행수 대조는 전부 도구 쪽에만 있었고
      // 액션 자체는 아무 조건 없이 지웠다. 아래 1~5는 그 호출을 각각 독립적으로 막는다.
      // 경위: docs/place-rows-cause-2026-11-14.md
      const ALLOWED_KEYS = ['pairs', 'export', 'dry', 'confirm', 'expected_rows', 'reason', 'backup_file'];
      // (1) 모르는 옵션이 하나라도 있으면 아무것도 하지 않는다
      const unknown = Object.keys(data || {}).filter((k) => !ALLOWED_KEYS.includes(k));
      if (unknown.length) {
        return res.status(400).json({
          ok: false,
          error: `모르는 옵션 ${unknown.join(', ')} — 아무것도 하지 않았습니다.`,
          allowed: ALLOWED_KEYS,
        });
      }
      const pairs = Array.isArray(data.pairs) ? data.pairs : [];
      if (!pairs.length) return res.status(200).json({ ok: true, pairs: 0, rows: 0, per: [] });
      const byDate = {};
      for (const p of pairs) {
        const d = String(p.date || '').slice(0, 10);
        if (d.length !== 10 || d[4] !== '-' || d[7] !== '-' || !p.keyword) continue;
        (byDate[d] = byDate[d] || new Set()).add(String(p.keyword));
      }
      const inList = (ks) => '(' + ks.map((k) => '"' + encodeURIComponent(k) + '"').join(',') + ')';
      const count = async (d, ks) => {
        let c = 0;
        // 10개씩 + 끝까지 받기. limit=5000을 줘도 Supabase가 1,000행으로 깎는다
        // (2026-11-16 실측: 1,500행짜리 요청 → 1,000행만 돌아옴). 세는 값이 적게 나오면
        // 백업이 빈 채로 삭제가 나가므로, 반드시 supaFetchAll로 끝까지 받는다.
        for (let i = 0; i < ks.length; i += 10) {
          const r = await supaFetchAll(`/place_rankings?checked_date=eq.${d}&keyword=in.${inList(ks.slice(i, i + 10))}&select=id&order=id.asc`);
          c += Array.isArray(r) ? r.length : 0;
        }
        return c;
      };
      // export: 삭제 전 백업용. 날짜 하나씩, 삭제와 똑같은 필터로 행을 그대로 돌려준다.
      if (data.export) {
        const d = String(data.export).slice(0, 10);
        const ks = byDate[d] ? [...byDate[d]] : [];
        const out = [];
        for (let i = 0; i < ks.length; i += 5) {
          const r = await supaFetchAll(`/place_rankings?checked_date=eq.${d}&keyword=in.${inList(ks.slice(i, i + 5))}&order=id.asc`);
          if (Array.isArray(r)) out.push(...r);
        }
        return res.status(200).json({ ok: true, date: d, keywords: ks.length, rows: out.length, result: out });
      }
      // (2) 기본은 "세기"다. 삭제는 confirm === true 일 때만. 플래그를 빠뜨리면 지우지 않는다.
      const doDelete = data.confirm === true;
      // 삭제든 아니든 항상 먼저 센다 — 이 숫자가 (3)(4)의 판정 근거다.
      const per = [];
      let rows = 0, npair = 0;
      for (const d of Object.keys(byDate).sort()) {
        const ks = [...byDate[d]];
        npair += ks.length;
        const c = await count(d, ks);
        per.push({ date: d, keywords: ks.length, rows: c });
        rows += c;
      }
      if (!doDelete) return res.status(200).json({ ok: true, dry: true, pairs: npair, rows, per });
      // (3) 예상 행 수를 선언해야 하고, 실제와 정확히 같아야 한다
      if (!Number.isInteger(data.expected_rows)) {
        return res.status(400).json({ ok: false, error: 'expected_rows(정수)를 선언해야 삭제합니다. 한 행도 지우지 않았습니다.', counted: rows, per });
      }
      if (data.expected_rows !== rows) {
        return res.status(400).json({ ok: false, error: `선언 ${data.expected_rows}행 ≠ 실제 ${rows}행 — 한 행도 지우지 않았습니다.`, counted: rows, per });
      }
      // (4) 한 호출 절대 상한 — 선언이 맞아도 이 수를 넘으면 거부한다
      const HARD_CAP = 30000;
      if (rows > HARD_CAP) {
        return res.status(400).json({ ok: false, error: `한 호출 상한 ${HARD_CAP}행을 넘습니다(${rows}행). 나눠서 하세요.`, counted: rows, per });
      }
      // (5) 백업 경로와 사유를 선언해야 한다
      //     주의: 이 함수는 Vercel 에서 돌아 스크래퍼 서버의 파일을 볼 수 없다. 경로는 기록만 하고
      //     파일 존재는 도구(contam_cleanup.mjs)가 확인한다. 실질 방어는 (3)의 행 수 일치다.
      if (typeof data.backup_file !== 'string' || !data.backup_file.trim()) {
        return res.status(400).json({ ok: false, error: 'backup_file(백업 경로)을 선언해야 삭제합니다.', counted: rows, per });
      }
      if (typeof data.reason !== 'string' || data.reason.trim().length < 5) {
        return res.status(400).json({ ok: false, error: 'reason(사유, 5자 이상)을 선언해야 삭제합니다.', counted: rows, per });
      }
      // 2026-11-21 DB 가드 이후: 직접 DELETE 는 한 문장 5,000행에서 막힌다. 승인된 대량 삭제는
      // 날짜마다 purge_place_pairs(날짜, 키워드들, 예상 행 수, 사유) 로만 한다 — DB 가 다시 세서
      // 다르면 한 행도 지우지 않고, 감사 기록(place_rankings_delete_audit)을 남긴다.
      for (const p of per) {
        const ks = [...byDate[p.date]];
        const r = await supaFetch('/rpc/purge_place_pairs', {
          method: 'POST',
          body: JSON.stringify({ p_date: p.date, p_keywords: ks, p_expected_rows: p.rows, p_reason: `${data.reason.trim()} | backup=${data.backup_file.trim()}` }),
        });
        p.deleted = typeof r === 'number' ? r : Number(r) || 0;
        p.left = await count(p.date, ks);
      }
      const deleted = per.reduce((a, p) => a + (p.deleted || 0), 0);
      return res.status(200).json({
        ok: true, dry: false, pairs: npair, rows: deleted, counted: rows,
        backup_file: data.backup_file, reason: data.reason, per,
      });
    }

    // ===== 플레이스 순위 일일 백업·행 수 감시 (읽기 전용, 크론 시크릿 전용) =====
    // 설계: docs/place-backup-monitor-design-2026-11.md. 서버 도구 scraper/tools/place_backup_watch.mjs 가 부른다.
    // 둘 다 아무것도 쓰지 않는다. 모르는 옵션은 거부한다(2026-11-14 사고: 무시된 옵션 때문에 삭제가 돌았다).
    if (action === 'place_day_counts' || action === 'export_place_day') {
      if (!isCron) return res.status(403).json({ ok: false, error: '관리 전용 액션입니다.' });
      const ALLOWED = action === 'place_day_counts' ? ['from', 'to'] : ['date', 'after_id', 'limit'];
      const unknown = Object.keys(data || {}).filter((k) => !ALLOWED.includes(k));
      if (unknown.length) return res.status(400).json({ ok: false, error: `모르는 옵션 ${unknown.join(', ')} — 아무것도 하지 않았습니다.` });
      const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
      if (action === 'place_day_counts') {
        // 하루 단위로 부르는 것을 전제로 한다(차가운 디스크에서 14일을 한 번에 세면 8초 제한에 걸린다 — 2026-11-22 실측 7.6초).
        if (!isDate(data.from) || !isDate(data.to) || data.from > data.to) return res.status(400).json({ ok: false, error: 'from/to(YYYY-MM-DD) 필요' });
        if ((Date.parse(data.to) - Date.parse(data.from)) / 86400000 > 6) return res.status(400).json({ ok: false, error: '한 번에 7일까지만 셉니다.' });
        const result = await supaFetch('/rpc/place_day_counts', { method: 'POST', body: JSON.stringify({ p_from: data.from, p_to: data.to }) });
        return res.status(200).json({ ok: true, result });
      }
      // export_place_day: 그날 행을 id 순으로 after_id 다음부터 limit 행(최대 5,000 — 응답 4.5MB 상한 아래로)
      if (!isDate(data.date)) return res.status(400).json({ ok: false, error: 'date(YYYY-MM-DD) 필요' });
      const after = Number.isInteger(data.after_id) && data.after_id >= 0 ? data.after_id : 0;
      const lim = Math.min(5000, Math.max(1, Number.isInteger(data.limit) ? data.limit : 5000));
      const rows = await supaFetchAll(
        `/place_rankings?checked_date=eq.${data.date}&id=gt.${after}&order=id.asc&select=id,keyword,checked_date,rank,place_id,owner_id,name,category,visitor_reviews,blog_reviews,saves,created_at`,
        1000, lim);
      return res.status(200).json({ ok: true, result: rows, last_id: rows.length ? rows[rows.length - 1].id : after, done: rows.length < lim });
    }

    // ===== 블로그 진단 =====
    // 블로그 공개정보(RSS+본문 통계) — NCP /blog-profile 프록시. 새 서버리스 함수 없이 db.js 안에서 처리.
    if (action === 'blog_profile') {
      const base = process.env.KOREAN_SCRAPER_URL, key = process.env.KOREAN_SCRAPER_KEY;
      if (!base || !key) return res.status(200).json({ ok: false, error: '스크래퍼 미설정' });
      const id = encodeURIComponent(String(data.blog_id || '').trim());
      const bodies = Math.min(15, Math.max(0, parseInt(data.bodies, 10) || 10));
      const r = await fetch(`${base.replace(/\/$/, '')}/blog-profile?id=${id}&bodies=${bodies}`, { headers: { Authorization: `Bearer ${key}` } });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j || j.ok === false) return res.status(200).json({ ok: false, error: (j && j.error) || `스크래퍼 ${r.status}` });
      return res.status(200).json({ ok: true, ...j });
    }
    // 진단/예측 테이블은 나중에 생성될 수 있다 → 없으면 에러 대신 missing_table 플래그로 알린다.
    const MISSING = (e) => /does not exist|schema cache|relation .* does not exist|Could not find the table/i.test(String(e && e.message));
    if (action === 'save_blog_diagnosis') {
      const body = { blog_id: data.blog_id, store_id: data.store_id || null, score: data.score, grade: data.grade || null, breakdown: data.breakdown || null, posts: data.posts || null, flags: data.flags || null };
      if (cronOwner) body.owner_id = cronOwner;
      try { const result = await supaFetch('/blog_diagnoses', { method: 'POST', body: JSON.stringify(body) }); return res.status(200).json({ ok: true, result }); }
      catch (e) { if (MISSING(e)) return res.status(200).json({ ok: false, missing_table: true }); throw e; }
    }
    if (action === 'list_blog_diagnoses') {
      // 백분위 계산용: 블로그별 최신 점수만 필요하므로 최근 500건만
      try { const result = await supaFetch('/blog_diagnoses?select=blog_id,score,created_at&order=created_at.desc&limit=500'); return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] }); }
      catch (e) { if (MISSING(e)) return res.status(200).json({ ok: false, missing_table: true, result: [] }); throw e; }
    }
    if (action === 'save_blog_prediction') {
      const body = { blog_id: data.blog_id, store_id: data.store_id || null, keyword: data.keyword, probability: data.probability, expected_band: data.expected_band || null, inputs: data.inputs || null, target_date: data.target_date || null };
      if (cronOwner) body.owner_id = cronOwner;
      try { const result = await supaFetch('/blog_predictions', { method: 'POST', body: JSON.stringify(body) }); return res.status(200).json({ ok: true, result }); }
      catch (e) { if (MISSING(e)) return res.status(200).json({ ok: false, missing_table: true }); throw e; }
    }
    // 심사한 블로거가 실제로 그 키워드로 글을 써서 순위에 잡혔는지 찾는다(예측 검증 자동 연결).
    // store_rankings.matches 안의 blog URL에서 블로거 아이디를 대조 — 사장님이 따로 입력할 것 없음.
    if (action === 'find_blog_keyword_rank') {
      const kw = encodeURIComponent(String(data.keyword || ''));
      const since = String(data.since || '').slice(0, 10);
      const rows = await supaFetch(`/store_rankings?keyword=eq.${kw}&checked_date=gte.${since}&select=keyword,checked_date,rank,matched_blog_url,matches&order=checked_date.desc&limit=200`);
      const id = String(data.blog_id || '').toLowerCase();
      let best = null;
      for (const r of (Array.isArray(rows) ? rows : [])) {
        const list = Array.isArray(r.matches) ? r.matches : (r.matched_blog_url ? [{ rank: r.rank, url: r.matched_blog_url }] : []);
        for (const m of list) {
          const bid = ((String(m && m.url || '').match(/blog\.naver\.com\/([A-Za-z0-9_-]+)/) || [])[1] || '').toLowerCase();
          if (bid && bid === id && m.rank > 0 && (!best || m.rank < best.rank)) best = { rank: m.rank, checked_date: r.checked_date, url: m.url };
        }
      }
      return res.status(200).json({ ok: true, found: !!best, ...(best || {}) });
    }
    if (action === 'list_pending_predictions') {
      // 검증일이 지났는데 아직 검증 안 된 예측(주간 검증 배치용)
      const today = new Date().toISOString().slice(0, 10);
      try { const rows = await supaFetch(`/blog_predictions?select=id,blog_id,store_id,keyword,probability,target_date&verified_at=is.null&target_date=lte.${today}&limit=500`);
        return res.status(200).json({ ok: true, result: Array.isArray(rows) ? rows : [] }); }
      catch (e) { if (MISSING(e)) return res.status(200).json({ ok: false, missing_table: true, result: [] }); throw e; }
    }
    if (action === 'set_prediction_verified') {
      try { const r = await supaFetch(`/blog_predictions?id=eq.${parseInt(data.id, 10)}`, { method: 'PATCH', body: JSON.stringify({ verified_rank: data.verified_rank, verified_at: new Date().toISOString() }) });
        return res.status(200).json({ ok: true, result: r }); }
      catch (e) { if (MISSING(e)) return res.status(200).json({ ok: false, missing_table: true }); throw e; }
    }
    if (action === 'get_prediction_accuracy') {
      // 최근 30일 중 검증 완료(verified_rank 채워짐)분으로 적중률 계산
      const since = new Date(Date.now() - 30 * 86400000).toISOString();
      try {
        // limit=1000은 '1,000행까지만'이 아니라 '여기서 끊긴다'는 뜻이었다. 적중률은 전수 집계라
        // 잘리면 수치가 틀린다 → supaFetchAll로 끝까지 받는다.
        const rows = await supaFetchAll(`/blog_predictions?select=probability,verified_rank,verified_at&verified_at=not.is.null&created_at=gte.${since}&order=id.asc`);
        const list = Array.isArray(rows) ? rows : [];
        const high = list.filter((r) => Number(r.probability) >= 60);
        const hit = high.filter((r) => r.verified_rank != null && r.verified_rank > 0 && r.verified_rank <= 7).length;
        return res.status(200).json({ ok: true, sample: high.length, total: list.length, accuracy: high.length ? Math.round((hit / high.length) * 100) : null });
      } catch (e) { if (MISSING(e)) return res.status(200).json({ ok: false, missing_table: true }); throw e; }
    }

    // 진단: Vercel이 실제로 어떤 스크래퍼 주소를 보고 있는지 확인(크론 시크릿 필요).
    // IP 교체 후 "환경변수가 반영됐는지"를 추측 대신 사실로 확인하려고 둔다.
    if (action === 'scraper_diag') {
      if (!isCron) return res.status(403).json({ ok: false, error: '권한 없음' });
      const base = (process.env.KOREAN_SCRAPER_URL || '').trim();
      if (!base) return res.status(200).json({ ok: false, error: 'KOREAN_SCRAPER_URL 미설정' });
      const t0 = Date.now();
      let reach = null, err = null;
      try {
        const r = await fetch(`${base.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(8000) });
        reach = `HTTP ${r.status}`;
      } catch (e) { err = String(e && e.message || e); }
      return res.status(200).json({
        ok: true,
        url_raw: JSON.stringify(process.env.KOREAN_SCRAPER_URL || null),  // 앞뒤 공백·줄바꿈까지 보이게
        reach, err, ms: Date.now() - t0,
      });
    }

    // 수집 실패 현황(NCP failures.log 프록시) — 대시보드 배너용. 스크래퍼 키는 서버에만.
    if (action === 'get_collect_failures') {
      const base = process.env.KOREAN_SCRAPER_URL;
      const key = process.env.KOREAN_SCRAPER_KEY;
      if (!base || !key) return res.status(200).json({ ok: false, error: '스크래퍼 미설정' });
      const r = await fetch(`${base.replace(/\/$/, '')}/failures`, { headers: { Authorization: `Bearer ${key}` } });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j) return res.status(200).json({ ok: false, error: `스크래퍼 ${r.status}` });
      return res.status(200).json({ ok: true, failures: j.failures || [], held: j.held || null, heldCount: j.heldCount || 0, notRunCount: j.notRunCount || 0, lastPlace: j.lastPlace || null, lastBlog: j.lastBlog || null });
    }

    // 키워드별 최근 수집일(빠름) — "한 번도 수집 안 된" 키워드 판별용(재진입 이어하기).
    // 미노출 키워드도 스냅샷 자체는 있으므로(우리 매장 행만 없음) 이 액션으로 구분한다.
    if (action === 'get_place_collect_status') {
      const kws = Array.isArray(data.keywords) ? data.keywords.slice(0, 60) : [];
      const out = {};
      await Promise.all(kws.map(async (k) => {
        try {
          const r = await supaFetch(`/place_rankings?keyword=eq.${encodeURIComponent(k)}&select=checked_date&order=checked_date.desc&limit=1`);
          out[k] = Array.isArray(r) && r[0] ? r[0].checked_date : null;
        } catch { out[k] = null; }
      }));
      return res.status(200).json({ ok: true, result: out });
    }

    // 키워드의 가장 최근 수집일 전체 스냅샷(상위 300 목록) — SEO 분석용
    if (action === 'get_place_snapshot') {
      const enc = encodeURIComponent(data.keyword);
      const last = await supaFetch(`/place_rankings?keyword=eq.${enc}&select=checked_date&order=checked_date.desc&limit=1`);
      if (!Array.isArray(last) || !last.length) return res.status(200).json({ ok: true, result: [], checked_date: null });
      const d = last[0].checked_date;
      const rows = await supaFetch(`/place_rankings?keyword=eq.${enc}&checked_date=eq.${d}&order=rank.asc&limit=300`);
      return res.status(200).json({ ok: true, result: Array.isArray(rows) ? rows : [], checked_date: d });
    }

    // ===== 포인트(발주) =====
    // 내 포인트 잔액(원장 합산) — RLS로 본인 것만
    if (action === 'get_point_balance') {
      // 돈 계산이다. 원장이 1,000줄을 넘으면 한 요청으로는 잔액이 적게 나온다 → 끝까지 받는다.
      const rows = await supaFetchAll('/point_transactions?select=amount&order=id.asc');
      const balance = (Array.isArray(rows) ? rows : []).reduce((s, r) => s + (Number(r.amount) || 0), 0);
      return res.status(200).json({ ok: true, balance });
    }
    // 내 포인트 내역
    if (action === 'list_point_transactions') {
      const result = await supaFetch('/point_transactions?select=*&order=created_at.desc&limit=100');
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    // 세금계산서 신청 접수(본인) — business_number+email(+상호/충전건)
    if (action === 'create_tax_invoice_request') {
      const body = { business_number: data.business_number, email: data.email, company_name: data.company_name || null, related_transaction_id: data.related_transaction_id || null };
      const result = await supaFetch('/tax_invoice_requests', { method: 'POST', body: JSON.stringify(body) });
      return res.status(200).json({ ok: true, result });
    }
    // 발주 생성 — 원자적 RPC(잔액확인+차감+주문). auth.uid() 기준 본인 소유.
    if (action === 'create_order') {
      const body = {
        p_category: data.category || null,
        p_product_name: data.product_name || null,
        p_options: data.options || null,
        p_unit_price: Number(data.unit_price) || 0,
        p_quantity: Number(data.quantity) || 0,
        p_total_price: Number(data.total_price) || 0,
        p_store_id: data.store_id || null,
      };
      const result = await supaFetch('/rpc/create_order', { method: 'POST', body: JSON.stringify(body) });
      return res.status(200).json({ ok: true, result });
    }
    // 내 주문내역(RLS 본인/관리자)
    if (action === 'list_orders') {
      const result = await supaFetch('/orders?select=*&order=created_at.desc&limit=200');
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    // (관리자) 전체 주문 조회 — RPC 내부 is_admin() 검증, 비관리자는 0행
    if (action === 'admin_list_orders') {
      const result = await supaFetch('/rpc/admin_list_orders', { method: 'POST', body: JSON.stringify({}) });
      return res.status(200).json({ ok: true, result: Array.isArray(result) ? result : [] });
    }
    // (관리자) 주문 상태 변경 — RPC 내부 is_admin() 검증
    if (action === 'admin_set_order_status') {
      const result = await supaFetch('/rpc/admin_set_order_status', { method: 'POST', body: JSON.stringify({ p_order_id: data.order_id, p_status: data.status }) });
      return res.status(200).json({ ok: true, result });
    }

    // ===== 임베드(끼워 넣기) =====
    // 토큰 하나로 호출되는 읽기 전용 액션. 로그인도 크론 시크릿도 필요 없고, 대신
    //  - 토큰으로 매장을 정한다(요청에 store_id가 와도 무시한다),
    //  - 없는 토큰과 꺼진 토큰에 같은 응답을 준다(존재 여부를 알려주지 않는다),
    //  - 그 매장 화면에 필요한 값만 담는다.
    if (action === 'embed_data') {
      const token = String((data && data.token) || '').trim();
      const DENY = { ok: false, error: '표시할 수 없는 링크입니다.' };
      if (token.length < 32 || token.length > 128 || !/^[A-Za-z0-9_-]+$/.test(token)) return res.status(200).json(DENY);
      let hit;
      try {
        hit = await supaFetch(`/embed_tokens?token=eq.${encodeURIComponent(token)}&enabled=is.true&select=store_id`);
      } catch (e) {
        // 테이블이 아직 없어도 밖에서는 똑같이 보여야 한다(설정 상태를 알려주지 않는다).
        // 준비가 안 됐다는 안내는 로그인한 관리자에게만(embed_admin) 보여준다.
        if (MISSING(e)) return res.status(200).json(DENY);
        throw e;
      }
      if (!Array.isArray(hit) || !hit.length) return res.status(200).json(DENY);
      const sid = hit[0].store_id;
      const days = 31;
      const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
      const [stRows, pkRows, bkRows, blogRank] = await Promise.all([
        supaFetch(`/stores?id=eq.${sid}&select=id,name,place_id,category,address`).catch(() => []),
        supaFetch(`/store_place_keywords?store_id=eq.${sid}&select=keyword,created_at&order=created_at.asc`).catch(() => []),
        supaFetch(`/store_keywords?store_id=eq.${sid}&select=keyword&order=created_at.asc`).catch(() => []),
        supaFetchAll(`/store_rankings?store_id=eq.${sid}&checked_date=gte.${since}&order=checked_date.desc`).catch(() => []),
      ]);
      const store = (Array.isArray(stRows) && stRows[0]) || null;
      if (!store) return res.status(200).json(DENY);
      const placeKws = (Array.isArray(pkRows) ? pkRows : []).map((r) => r.keyword);
      const pid = encodeURIComponent(String(store.place_id || ''));
      let placeRows = [], collected = {}, cut = {};
      if (pid && placeKws.length) {
        const got = await Promise.all(placeKws.map((k) => supaFetch(
          `/place_rankings?place_id=eq.${pid}&keyword=eq.${encodeURIComponent(k)}&checked_date=gte.${since}&select=keyword,checked_date,rank,saves,visitor_reviews,blog_reviews&order=checked_date.desc`
        ).catch(() => [])));
        placeRows = got.flat().filter(Boolean);
        // 1위 행 = 그날 수집 있음. 50·100·…·250위와 그 다음 순위 행 = 그날 목록이 N위에서 끊겼는지(2026-12-04, 화면과 같은 규칙)
        const B = [50, 100, 150, 200, 250];
        const RANKS = [1, ...B.flatMap((n) => [n, n + 1])].join(',');
        const dates = await Promise.all(placeKws.map((k) => supaFetchAll(
          `/place_rankings?keyword=eq.${encodeURIComponent(k)}&rank=in.(${RANKS})&checked_date=gte.${since}&select=checked_date,rank&order=checked_date.asc,rank.asc`
        ).catch(() => [])));
        placeKws.forEach((k, i) => {
          const rows = dates[i] || [];
          collected[k] = [...new Set(rows.filter((r) => r.rank === 1).map((r) => r.checked_date))];
          const has = {};
          for (const r of rows) (has[r.checked_date] ||= new Set()).add(r.rank);
          for (const d of collected[k]) { const n = B.filter((b) => has[d].has(b) && !has[d].has(b + 1)).pop(); if (n) (cut[k] ||= {})[d] = n; }
        });
      }
      // 오늘 0곳 보류·미수집 키워드(원래 화면의 "보류"·"오늘 미수집" 칸과 같게). 이 매장 키워드만 걸러서 준다.
      let held = null;
      try {
        const base = (process.env.KOREAN_SCRAPER_URL || '').replace(/\/$/, '');
        if (base && process.env.KOREAN_SCRAPER_KEY && placeKws.length) {
          const fr = await fetch(`${base}/failures`, { headers: { Authorization: `Bearer ${process.env.KOREAN_SCRAPER_KEY}` }, signal: AbortSignal.timeout(3000) });
          const fj = fr.ok ? await fr.json().catch(() => null) : null;
          if (fj && fj.held && fj.held.date) {
            const mine = new Set(placeKws);
            held = { date: fj.held.date, keywords: (fj.held.keywords || []).filter((k) => mine.has(k)), notRun: (fj.held.notRun || []).filter((k) => mine.has(k)) };
          }
        }
      } catch {}
      return res.status(200).json({
        ok: true,
        store: { name: store.name, category: store.category || '', address: store.address || '', place_id: String(store.place_id || '') },
        held,
        placeKeywords: (Array.isArray(pkRows) ? pkRows : []).map((r) => ({ keyword: r.keyword, created_at: r.created_at })),
        placeRows,
        collected,
        cut,
        blogKeywords: (Array.isArray(bkRows) ? bkRows : []).map((r) => r.keyword),
        // 블로그 순위 행은 화면에 쓰는 값(순위·글 주소·제목)만 골라 담는다. 저장된 항목에 다른 값(점수 등)이
        // 붙어 있어도 임베드 응답으로는 내려가지 않게 한다(2026-12-17 대표 결정: 블로그 노출점수 고객 비공개).
        blogRows: (Array.isArray(blogRank) ? blogRank : []).map((r) => ({
          keyword: r.keyword, checked_date: r.checked_date, rank: r.rank, matched_blog_url: r.matched_blog_url, matched_title: r.matched_title,
          matches: Array.isArray(r.matches) ? r.matches.map((m) => ({ rank: m && m.rank, url: m && m.url, title: m && m.title })) : r.matches,
        })),
      });
    }

    // 임베드 링크 관리(발급·재발급·끄기) — 관리자만. 관리자 여부는 사용자 JWT로 본인 profiles를
    // 읽어 서버에서 확인한다(서명 검증은 Supabase가 한다). 토큰 테이블 자체는 service_role로만 만진다.
    if (action === 'embed_admin') {
      // 크론 시크릿(서버 자신)도 관리자로 본다 — 점검 도구(tools/embed_test.mjs)가 쓰는 길이다.
      // 사용자가 보내는 경로는 아래처럼 JWT로 본인 profiles.is_admin을 확인해야만 통과한다.
      if (!userToken && !isCron) return res.status(403).json({ ok: false, error: '관리자만 쓸 수 있습니다.' });
      let admin = isCron;
      try {
        if (admin) throw { skip: true };
        const me = await fetch(`${SUPABASE_URL}/rest/v1/profiles?select=id,is_admin&limit=1`, {
          headers: { apikey: ANON_KEY, Authorization: `Bearer ${userToken}` },
        }).then((r) => (r.ok ? r.json() : null));
        admin = Array.isArray(me) && me[0] && me[0].is_admin === true;
      } catch (e) { if (!(e && e.skip)) admin = false; }
      if (!admin) return res.status(403).json({ ok: false, error: '관리자만 쓸 수 있습니다.' });
      const op = String(data.op || 'get');
      const sid = parseInt(data.store_id, 10);
      if (!sid) return res.status(200).json({ ok: false, error: '매장을 고르세요.' });
      const newToken = () => { const b = new Uint8Array(24); globalThis.crypto.getRandomValues(b); return Buffer.from(b).toString('base64url'); };
      try {
        if (op === 'get') {
          const rows = await supaFetch(`/embed_tokens?store_id=eq.${sid}&enabled=is.true&select=token,created_at,rotated_at`);
          return res.status(200).json({ ok: true, result: (Array.isArray(rows) && rows[0]) || null });
        }
        if (op === 'issue' || op === 'rotate') {
          await supaFetch(`/embed_tokens?store_id=eq.${sid}&enabled=is.true`, { method: 'PATCH', body: JSON.stringify({ enabled: false, rotated_at: new Date().toISOString() }) });
          const row = await supaFetch('/embed_tokens', { method: 'POST', body: JSON.stringify({ store_id: sid, token: newToken(), owner_id: data.owner_id || null }) });
          return res.status(200).json({ ok: true, result: Array.isArray(row) ? row[0] : row });
        }
        if (op === 'disable') {
          await supaFetch(`/embed_tokens?store_id=eq.${sid}&enabled=is.true`, { method: 'PATCH', body: JSON.stringify({ enabled: false, rotated_at: new Date().toISOString() }) });
          return res.status(200).json({ ok: true, result: null });
        }
      } catch (e) {
        if (MISSING(e)) return res.status(200).json({ ok: false, error: 'embed_tokens 테이블이 아직 없습니다. sql/2026-11-14_embed_tokens.sql을 한 번 실행해 주세요.', setup_needed: true });
        throw e;
      }
      return res.status(200).json({ ok: false, error: '알 수 없는 작업' });
    }

    // 표별 행 수 — 이전(프로젝트 옮기기) 전후 대조용 기준값. 크론 시크릿 전용, 읽기만 한다.
    // count=exact + limit=0 이라 행을 받아오지 않고 Content-Range 헤더의 총계만 읽는다
    // (1,000행 상한과 무관하다 — 세는 일을 Postgres가 한다).
    if (action === 'table_counts') {
      if (!isCron) return res.status(403).json({ ok: false, error: '권한 없음' });
      const TABLES = ['stores', 'store_keywords', 'store_place_keywords', 'place_keywords',
        'store_rankings', 'place_rankings', 'store_place_fetches', 'store_blog_posts',
        'blogs', 'posts', 'rank_history', 'blog_diagnoses', 'blog_predictions',
        'profiles', 'orders', 'point_transactions', 'tax_invoice_requests', 'embed_tokens'];
      const countOf = async (q) => {
        const r = await fetch(`${SUPABASE_URL}/rest/v1/${q}`, {
          headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, Prefer: 'count=exact' },
        });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const n = parseInt(String(r.headers.get('content-range') || '').split('/')[1], 10);
        return Number.isFinite(n) ? n : null;
      };
      // 큰 표(place_rankings 등)는 한 번에 세면 Postgres 제한시간(HTTP 500)에 걸린다.
      // 그때는 checked_date 로 달을 끊어 세고 더한다 — 추정치가 아니라 여전히 정확한 수다.
      const byMonth = async (t) => {
        let total = 0, months = 0;
        for (let y = 2026; y <= new Date().getFullYear(); y++) {
          for (let m = 1; m <= 12; m++) {
            const from = `${y}-${String(m).padStart(2, '0')}-01`;
            const to = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
            if (from > new Date().toISOString().slice(0, 10)) continue;
            total += await countOf(`${t}?select=id&checked_date=gte.${from}&checked_date=lt.${to}&limit=0`);
            months++;
          }
        }
        return { total, months };
      };
      const one = async (t) => {
        try {
          return { table: t, rows: await countOf(`${t}?select=*&limit=0`) };
        } catch (e) {
          const msg = String(e.message || e);
          if (/HTTP 5/.test(msg)) {
            try { const b = await byMonth(t); return { table: t, rows: b.total, how: `달별 ${b.months}구간 합산` }; }
            catch (e2) { return { table: t, error: `${msg} → 달별 합산도 실패: ${String(e2.message || e2).slice(0, 50)}` }; }
          }
          return { table: t, error: msg.slice(0, 80) };
        }
      };
      const result = [];
      for (let i = 0; i < TABLES.length; i += 3) result.push(...await Promise.all(TABLES.slice(i, i + 3).map(one)));
      return res.status(200).json({ ok: true, at: new Date().toISOString(), result });
    }

    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (e) {
    // 다시 시도해도 풀리지 않는 실패(권한·접근 규칙·제약 조건)는 숨기지 않는다(2026-12-16):
    // 화면에 빨간 "저장 실패 — 원인"을 띄우도록 permanent 로 표시하고, 수집 서버를 통해 텔레그램으로 알린다(같은 원인 하루 1회).
    const pf = saveFail.classify(e.message);
    if (pf) {
      await saveFail.report(pf, action);
      return res.status(500).json({ ok: false, error: e.message, permanent: true, cause: `저장 실패 — ${pf.cause}` });
    }
    return res.status(500).json({ ok: false, error: e.message });
  }
}
