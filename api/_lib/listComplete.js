// "완전한 목록" 판정 (2026-12-11 승인).
//
// 왜: 같은 날 두 목록을 비교하는 "더 긴 목록 유지"와 상위 겹침 비교는 2쪽 이후가 끊긴 목록에서 아침 300곳을
//     지키려고 만든 장치다. 그런데 원래 2~3곳뿐인 키워드에서 네이버가 한 곳을 빼고 주면(12/09 "해운대 연말모임 장소")
//     상위 2곳 비교가 '오염 의심'으로 잘못 걸린다.
// 규칙: 아래를 모두 만족할 때만 "완전한 목록"으로 보고, 그 두 비교를 건너뛰어 그대로 저장한다.
//   - 순위 목록 허용 목록(allowlist) 연산자에서 온 응답: list_meta.op 가 허용 이름이고 'opening'이 들어 있지 않으며,
//     수집 서버가 같은 판정(isListOp: 허용 이름·입력 있음·filterOpening 아님)으로 listOk=true 를 붙였다.
//   - 받은 수 = 네이버 전체 수(list_meta.total), 1곳 이상.
//   - 모든 요청이 HTTP 200, 출처는 own/direct 뿐, 요청별 받은 수의 합 = 받은 수.
//   하나라도 아니면(예전 수집 서버처럼 op 가 없을 때 포함) 지금까지와 똑같이 비교한다.
// 허용 목록은 scraper/src/captureSelect.js LIST_OPS 와 같아야 한다(PLACE_LIST_OPS 로 넓히면 여기도 같은 환경변수).
export const LIST_OPS_DB = new Set(
  ['getRestaurants', 'getPlaceListBeauty', 'getNxList']
    .concat(String(process.env.PLACE_LIST_OPS || '').split(',').map((x) => x.trim()).filter(Boolean))
);

export function isCompleteAllowlisted(lm, n) {
  if (!lm || typeof lm !== 'object') return false;
  const op = typeof lm.op === 'string' ? lm.op : '';
  if (!op || !LIST_OPS_DB.has(op) || /opening/i.test(op)) return false;
  if (lm.listOk !== true) return false;
  if (!Number.isInteger(lm.total) || lm.total < 1 || n !== lm.total) return false;
  const pages = Array.isArray(lm.pages) ? lm.pages : [];
  if (!pages.length) return false;
  let sum = 0;
  for (const p of pages) {
    if (!p || (p.src !== 'own' && p.src !== 'direct') || p.status !== 200 || !Number.isInteger(p.got) || p.got < 0) return false;
    sum += p.got;
  }
  return sum === n;
}
