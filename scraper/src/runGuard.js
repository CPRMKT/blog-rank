// 플레이스 회차 '멈춤 기준' 판정 (2026-12-11 승인: 키워드 묶음 추가 중 세션 없이도 알림).
// 네이버 조회 없음 — place-collect.log·out.log 만 읽는다. cron_watchdog.mjs 가 부르고 notify 로 알린다.
//
// 기준(사장님 지시 12/10·12/11):
//   ① 2쪽(101위~) 요청 중 429 비율 > 5%          — out.log [place-search] 줄의 direct@101:<상태>
//   ② 새 백오프(0곳 연속으로 35분 대기) 1회 이상     — place-collect.log "⏸ 0곳" 줄
//   ③ 아침 회차가 13:00 넘어 종료(또는 13:00에도 진행 중)
//   ④ 0곳 보류가 묶음 전 같은 회차 최대값 초과       — 12/05~12/10 실측 최대 아침 1건·저녁 3건(환경변수로 조정)
export const GUARD = {
  p2RatePct: parseFloat(process.env.GUARD_P2_429_PCT || '5'),
  amEndMin: (() => { const [h, m] = String(process.env.GUARD_AM_END || '13:00').split(':').map(Number); return h * 60 + (m || 0); })(),
  heldMax: { am: parseInt(process.env.GUARD_HELD_MAX_AM || '1', 10), pm: parseInt(process.env.GUARD_HELD_MAX_PM || '3', 10) },
};
const hm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
const inSlot = (min, slot) => (slot === 'am' ? min < 16 * 60 : min >= 16 * 60);

/**
 * @param {string} placeLog  place-collect.log 꼬리
 * @param {string} outLog    out.log 꼬리
 * @param {string} today     YYYY-MM-DD (KST)
 * @param {'am'|'pm'} slot
 * @param {number} nowMin    지금 시각(KST, 분)
 * @returns {{ ran:boolean, startMin, endMin, held, backoffs, p2, p2_429, p2Pct, breaches:string[] }}
 */
export function evaluateRun(placeLog, outLog, today, slot, nowMin, g = GUARD) {
  const r = { ran: false, startMin: null, endMin: null, held: null, backoffs: 0, p2: 0, p2_429: 0, p2Pct: null, breaches: [] };
  const TS = /^\[(\d{4}-\d\d-\d\d) (\d\d):(\d\d):\d\d KST\] (.*)$/;
  for (const l of String(placeLog).split('\n')) {
    const m = l.match(TS);
    if (!m || m[1] !== today) continue;
    const min = Number(m[2]) * 60 + Number(m[3]);
    if (!inSlot(min, slot)) continue;
    const msg = m[4];
    if (msg.startsWith('플레이스 순위 수집 시작')) { r.ran = true; if (r.startMin == null) r.startMin = min; }
    else if (/^\s*⏸ 0곳 \d+건 연속/.test(msg)) r.backoffs++;
    else if (msg.startsWith('완료 — 키워드')) {
      r.endMin = min;
      const h = msg.match(/0곳보류 (\d+)/); if (h) r.held = Number(h[1]);
    }
  }
  if (!r.ran) return r;
  // 2쪽 429: 회차 시작~종료(진행 중이면 지금) 사이 out.log 의 수집 요청 줄
  const from = r.startMin, to = r.endMin != null ? r.endMin : nowMin;
  const OT = /^(\d{4}-\d\d-\d\d)T(\d\d):(\d\d):\d\d: \[place-search\] (.*)$/;
  for (const l of String(outLog).split('\n')) {
    const m = l.match(OT);
    if (!m || m[1] !== today) continue;
    const min = Number(m[2]) * 60 + Number(m[3]);
    if (min < from || min > to) continue;
    for (const tok of m[4].split(' ')) {
      const d = tok.match(/^direct@101:(-?\d+)\//);
      if (d) { r.p2++; if (d[1] === '429') r.p2_429++; }
    }
  }
  r.p2Pct = r.p2 ? Math.round((r.p2_429 / r.p2) * 1000) / 10 : 0;

  if (r.p2 && r.p2Pct > g.p2RatePct) r.breaches.push(`2쪽(101위~) 429 ${r.p2_429}/${r.p2}건 = ${r.p2Pct}% (기준 ${g.p2RatePct}% 초과)`);
  if (r.backoffs > 0) r.breaches.push(`백오프 ${r.backoffs}회 (기준 0회)`);
  if (slot === 'am') {
    if (r.endMin != null && r.endMin > g.amEndMin) r.breaches.push(`아침 회차 ${hm(r.endMin)} 종료 (기준 ${hm(g.amEndMin)})`);
    else if (r.endMin == null && nowMin > g.amEndMin) r.breaches.push(`아침 회차가 ${hm(nowMin)}에도 끝나지 않음 (기준 ${hm(g.amEndMin)})`);
  }
  if (r.held != null && r.held > g.heldMax[slot]) r.breaches.push(`0곳 보류 ${r.held}건 (기준: 묶음 전 ${slot === 'am' ? '아침' : '저녁'} 최대 ${g.heldMax[slot]}건 초과)`);
  return r;
}

export function guardSummary(r, slot) {
  if (!r.ran) return `멈춤 기준(${slot}) 회차 없음`;
  return `멈춤 기준(${slot}) ${hm(r.startMin)}~${r.endMin != null ? hm(r.endMin) : '진행 중'} · 2쪽 429 ${r.p2_429}/${r.p2}(${r.p2Pct}%) · 백오프 ${r.backoffs} · 0곳 보류 ${r.held ?? '-'} → ${r.breaches.length ? '초과 ' + r.breaches.length + '건' : '이상 없음'}`;
}
