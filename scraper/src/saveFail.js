// 저장 실패 판별 — api/_lib/saveFail.js 의 classify 와 같은 규칙(수집 서버용 복사본). 바꿀 때 둘 다 바꿀 것.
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

