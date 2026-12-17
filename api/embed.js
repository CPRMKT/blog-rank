// api/embed.js — 임베드(끼워 넣기) 페이지.
//
// 2026-12-17 대표 결정: 임베드 화면 = 원래 "플레이스 순위 추적" 화면과 UI까지 똑같이.
// 그래서 임베드 전용 디자인을 따로 두지 않고, 원래 화면 파일(index.html)을 그대로 내려보낸다.
// 다른 점은 맨 앞에 "임베드 모드" 표시 한 줄을 끼워 넣는 것뿐이다. index.html 은 그 표시를 보고
//   - 로그인·메뉴·다른 탭을 띄우지 않고 플레이스 순위 추적 화면만 보여 주며
//   - 데이터를 바꾸는 버튼(다시 조회·삭제·키워드 등록·지금 수집 등)을 숨기고
//   - 데이터는 /api/db embed_data(토큰으로 묶인 매장 1곳) 하나로만 받는다.
// 원래 화면이 바뀌면 임베드도 같은 코드라 자동으로 같이 바뀐다.
//
// 왜 함수인가: 끼워 넣기를 허용할 도메인을 환경변수로 두고 응답 헤더
// (Content-Security-Policy: frame-ancestors)에 실어야 하기 때문.
// 환경변수 EMBED_ALLOWED_ORIGINS — 공백 또는 쉼표로 여러 개.
import fs from 'fs';
import path from 'path';

const DEFAULT_ORIGINS = 'https://cpr-saas-staging.vercel.app https://blog-rank-phi.vercel.app';
let cached = null; // { html, at, src }

async function loadShell(req) {
  if (cached && Date.now() - cached.at < 60000) return cached;
  // 1) 함수 묶음에 index.html 이 함께 들어 있으면 그것을 쓴다.
  // (import.meta 는 쓰지 않는다 — Vercel 이 이 파일을 CommonJS 로 바꿔 실행해 함수가 아예 뜨지 않는다. 2026-12-17)
  for (const f of [path.join(process.cwd(), 'index.html')]) {
    try { const html = fs.readFileSync(f, 'utf8'); if (html.includes('id="page-placetrack"')) return (cached = { html, at: Date.now(), src: 'fs' }); } catch {}
  }
  // 2) 없으면 같은 배포의 정적 index.html 을 받아 온다(같은 사이트 안 요청 — 네이버로 가는 요청이 아니다).
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'blog-rank-phi.vercel.app').split(',')[0].trim();
  const safeHost = /^[a-z0-9.-]+\.vercel\.app$|^localhost(:\d+)?$/i.test(host) ? host : 'blog-rank-phi.vercel.app';
  const proto = safeHost.startsWith('localhost') ? 'http' : 'https';
  const r = await fetch(`${proto}://${safeHost}/index.html`, { signal: AbortSignal.timeout(8000) });
  const html = await r.text();
  if (!r.ok || !html.includes('id="page-placetrack"')) throw new Error('shell ' + r.status);
  return (cached = { html, at: Date.now(), src: 'fetch' });
}

// 2026-12-17 대표 결정: 블로그 노출점수(CPR 블로그 지수·항목별 점수 등)는 고객 화면에 공개하지 않는다.
// 임베드는 고객이 보는 화면이므로, 원래 화면 파일에 들어 있는 "블로그 진단" 페이지(지수 게이지·항목별 점수
// 제목과 칸, 그 페이지 전용 스타일)를 통째로 잘라 낸다. 숨김이 아니라 응답에서 빠진다.
// 로그인한 원래 화면(index.html)은 손대지 않으므로 그대로 점수가 보인다.
// 잘라 낼 자리를 못 찾으면(파일 구조가 바뀌면) 임베드를 내보내지 않는다 — 점수 화면이 새어 나가지 않게.
function stripBlogDiag(html) {
  const a = html.indexOf('<!-- 블로그 진단 (CPR 자체지수');
  const b = html.indexOf('<!-- 플레이스 SEO 분석');
  if (a < 0 || b < 0 || b < a) return '';
  const start = html.lastIndexOf('<!-- =', a);   // 머리 주석 줄(=====)부터
  const end = html.lastIndexOf('<!-- =', b);     // 다음 페이지 머리 주석 줄 앞까지
  if (start < 0 || end <= a) return '';
  const out = html.slice(0, start) + html.slice(end);
  if (out.includes('id="page-blogdiag"')) return '';
  return out;
}

export default async function handler(req, res) {
  const allowed = String(process.env.EMBED_ALLOWED_ORIGINS || DEFAULT_ORIGINS)
    .split(/[\s,]+/).map((x) => x.trim().replace(/\/$/, '')).filter(Boolean);

  res.setHeader('Content-Security-Policy', `frame-ancestors 'self' ${allowed.join(' ')}`);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // X-Frame-Options는 일부러 넣지 않는다(넣으면 frame-ancestors보다 먼저 막힌다).

  let shell;
  try { shell = await loadShell(req); } catch (e) {
    return res.status(200).send('<!doctype html><meta charset="utf-8"><p style="font:14px sans-serif;color:#64748b;text-align:center;padding:28px">잠시 후 다시 열어 주세요.</p>');
  }
  res.setHeader('X-Embed-Shell', shell.src);
  const flag = `<script>window.__BLOGRANK_EMBED__=${JSON.stringify({ allowed })};document.documentElement.classList.add('embed');</script>`;
  let html = shell.html
    .replace(/<meta charset="UTF-8">/i, (m) => `${m}\n<meta name="robots" content="noindex,nofollow">\n<meta name="referrer" content="no-referrer">\n${flag}`)
    // 결제 스크립트는 임베드에 필요 없다(로그인·결제 화면을 띄우지 않는다).
    .replace(/<script src="https:\/\/js\.tosspayments\.com[^"]*"><\/script>\s*/i, '')
    .replace(/<title>[^<]*<\/title>/i, '<title>플레이스 순위</title>');
  html = stripBlogDiag(html);
  if (!html.includes('__BLOGRANK_EMBED__')) return res.status(200).send('<!doctype html><meta charset="utf-8"><p>표시할 수 없습니다.</p>');
  res.status(200).send(html);
}
