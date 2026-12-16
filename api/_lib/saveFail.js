// 다시 시도해도 풀리지 않는 저장 실패(권한·접근 규칙·제약 조건) 판별과 알림(2026-12-16 대표 지시: 저장 실패 숨김 금지).
// 판별 규칙은 scraper/src/saveFail.js 와 같다(서로 맞춰 둘 것 — tests/save_fail.test.mjs 가 둘을 함께 시험한다).
// 429·시간 초과 같은 일시 오류는 여기서 null → 지금처럼 재시도 대기.
export function classify(msg) {
  const m = String(msg || '');
  let r;
  if ((r = m.match(/permission denied for (table|function|sequence|schema) "?([\w.]+)"?/i))) return { key: `perm:${r[2]}`, cause: `${r[2]} ${r[1] === 'table' ? '표' : r[1] === 'function' ? '함수' : r[1]} 권한 없음` };
  if ((r = m.match(/row-level security policy for table "?([\w.]+)"?/i))) return { key: `rls:${r[1]}`, cause: `${r[1]} 표 접근 규칙(RLS)이 막음` };
  if ((r = m.match(/violates check constraint "?([\w.]+)"?/i))) return { key: `check:${r[1]}`, cause: `제약 조건 ${r[1]} 위반` };
  if ((r = m.match(/violates not-null constraint|null value in column "?(\w+)"?/i))) return { key: `null:${r[1] || '?'}`, cause: `필수 값 없음(${r[1] || '?'})` };
  if ((r = m.match(/violates foreign key constraint "?([\w.]+)"?/i))) return { key: `fk:${r[1]}`, cause: `연결된 행 없음(${r[1]})` };
  if (/owner required/i.test(m)) return { key: 'owner', cause: '소유자 없음' };
  return null;
}

// 수집 서버(텔레그램 토큰은 서버 .env 에만 있다)에 알린다. 같은 원인은 서버가 하루 1회로 묶는다.
export async function report(pf, action, where = 'api/db') {
  const base = (process.env.KOREAN_SCRAPER_URL || '').trim().replace(/\/$/, '');
  const key = process.env.KOREAN_SCRAPER_KEY;
  if (!pf || !base || !key) return false;
  try {
    const r = await fetch(`${base}/alerts/save-failure`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: pf.key, cause: pf.cause, action: String(action || '').slice(0, 60), where }),
      signal: AbortSignal.timeout(3000),
    });
    return r.ok;
  } catch { return false; }
}
