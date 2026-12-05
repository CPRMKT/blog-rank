// 수집 서버 Bearer 키 검사 (2026-12-06 승인: 키 교체 0단계).
//
// 왜: 키를 바꿀 때 Vercel(KOREAN_SCRAPER_KEY)과 서버(SCRAPER_API_KEY)를 동시에 바꿀 수 없어서,
//     잠시 옛 키·새 키를 함께 받아야 끊김이 없다.
// 규칙:
//   - main = SCRAPER_API_KEY : 지금까지와 똑같이 "Bearer <값>" 정확히 일치(공백 처리 없음).
//   - next = SCRAPER_API_KEY_NEXT, prev = SCRAPER_API_KEY_PREV : 교체 기간에만 쓴다.
//     비어 있거나 32자 미만이면 없는 것으로 본다(실수로 짧은 값이 들어가도 열리지 않게).
//   - 비교는 crypto.timingSafeEqual. 어느 키로 통과했는지는 개수만 센다(값은 어디에도 남기지 않는다).
import crypto from 'crypto';

export function buildKeys(env) {
  const keys = [];
  if (typeof env.SCRAPER_API_KEY === 'string' && env.SCRAPER_API_KEY.length > 0) keys.push(['main', env.SCRAPER_API_KEY]);
  for (const [name, v] of [['next', env.SCRAPER_API_KEY_NEXT], ['prev', env.SCRAPER_API_KEY_PREV]]) {
    const t = typeof v === 'string' ? v.trim() : '';
    if (t.length >= 32) keys.push([name, t]);
  }
  return keys.map(([name, v]) => [name, Buffer.from(`Bearer ${v}`)]);
}

/** Authorization 헤더 → 'main' | 'next' | 'prev' | null */
export function matchKey(keys, header) {
  const got = Buffer.from(String(header || ''));
  let hit = null;
  for (const [name, buf] of keys) {
    // 길이가 다르면 timingSafeEqual 이 던지므로 먼저 거른다(길이는 키마다 같은 64자라 정보가 새지 않음)
    if (got.length === buf.length && crypto.timingSafeEqual(got, buf) && !hit) hit = name;
  }
  return hit;
}
