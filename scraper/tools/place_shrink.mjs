// 플레이스 '목록 축소' 감시 (2026-12-04 승인) — 네이버 요청 없음, 로그·DB 집계만 읽는다.
//
// 왜: 11/26 부터 대부분 키워드가 50곳(1쪽)에서 끊겼는데, 백업 감시는 '과거 날짜가 줄었는지'만 봐서 못 잡았다.
// 규칙: 오늘(KST) 하루 저장 행 수, 또는 '100곳 이상 받은 키워드 수'가 최근 7일(오늘 제외) 중앙값보다
//       30% 넘게 줄면 텔레그램 kind 'place-shrink' 로 알린다(하루 3통·종류별 1통 규칙은 notify.mjs 그대로).
//
// - 하루 저장 행 수: DB(place_day_counts) 값을 받는다(호출하는 쪽이 넘긴다).
// - 100곳 이상 키워드 수: place-collect.log 의 저장 줄("• "키워드" → N곳 × 계정 K개 저장")에서 센다.
//   같은 날 여러 회차가 있으면 마지막 저장이 DB 에 남으므로(같은 날짜는 지우고 다시 넣는다) 마지막 값을 쓴다.
//   재조회 저장 줄("↻ … 재조회 N곳(회복) → 저장")도 같은 방식으로 반영한다.
//   같은 날 더 긴 목록을 유지한 줄("→ 이번 N곳, 같은 날 기존 M곳 유지")은 M 을 쓴다(2026-12-04~).
// - 기준 날짜가 3일 미만이면 판단하지 않는다.

export const SHRINK = 0.30;

/** 로그 텍스트 → { 'YYYY-MM-DD': { kw: N } } (그날 마지막 저장값) */
export function lastCountsByDay(text) {
  const out = {};
  for (const l of String(text).split('\n')) {
    let m = l.match(/^\[(\d{4}-\d\d-\d\d) \d\d:\d\d:\d\d KST\]\s+• "(.+)" → (\d+)곳 × 계정 \d+개 저장/);
    if (!m) m = l.match(/^\[(\d{4}-\d\d-\d\d) \d\d:\d\d:\d\d KST\]\s+↻ "(.+)" 대기 후 재조회 (\d+)곳\(회복\) → 저장/);
    // 2026-12-04~: 같은 날 더 긴 목록이 있어 이번 목록을 저장하지 않은 줄 → 그날 남은 길이는 '기존 N곳'
    if (!m) { const k = l.match(/^\[(\d{4}-\d\d-\d\d) \d\d:\d\d:\d\d KST\]\s+• "(.+)" → 이번 \d+곳, 같은 날 기존 (\d+)곳 유지/); if (k) m = k; }
    if (!m) continue;
    (out[m[1]] ||= {})[m[2]] = Number(m[3]);
  }
  return out;
}

export const ge100Of = (day) => Object.values(day || {}).filter((n) => n >= 100).length;

const median = (a) => { const s = [...a].sort((x, y) => x - y); const n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };
const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

/**
 * @param {string} today  KST 날짜
 * @param {Record<string, number>} rowsByDay  DB 하루 행 수(오늘·지난 7일 포함)
 * @param {string} logText  place-collect.log 내용
 * @returns {{today, rows, rowsMed, ge100, ge100Med, base, alerts: string[]}}
 */
export function judgeShrink(today, rowsByDay, logText) {
  const byDay = lastCountsByDay(logText);
  const prev = []; for (let i = 7; i >= 1; i--) prev.push(addDays(today, -i));
  const base = prev.filter((d) => rowsByDay[d] > 0 && byDay[d]);
  const rows = rowsByDay[today] || 0;
  const ge100 = ge100Of(byDay[today]);
  const r = { today, rows, rowsMed: null, ge100, ge100Med: null, base: base.length, alerts: [] };
  if (base.length < 3 || !byDay[today]) return r;   // 기준 부족 또는 오늘 수집 기록 없음(미수집은 다른 알림이 본다)
  r.rowsMed = median(base.map((d) => rowsByDay[d]));
  r.ge100Med = median(base.map((d) => ge100Of(byDay[d])));
  const pct = (a, b) => Math.round((1 - a / b) * 100);
  if (r.rowsMed > 0 && rows < r.rowsMed * (1 - SHRINK)) r.alerts.push(`하루 저장 행 수 ${rows.toLocaleString()} (7일 중앙값 ${Math.round(r.rowsMed).toLocaleString()}보다 ${pct(rows, r.rowsMed)}% 적음)`);
  if (r.ge100Med > 0 && ge100 < r.ge100Med * (1 - SHRINK)) r.alerts.push(`100곳 이상 받은 키워드 ${ge100}개 (7일 중앙값 ${r.ge100Med}개보다 ${pct(ge100, r.ge100Med)}% 적음)`);
  return r;
}
