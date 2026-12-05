// node scraper/tests/auth_keys.test.mjs — 키 교체 0단계 검사(가짜 키만 사용)
import assert from 'assert';
import { buildKeys, matchKey } from '../src/authKeys.js';
const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
// 지금 상태: main 만
let k = buildKeys({ SCRAPER_API_KEY: A });
assert.deepStrictEqual(k.map((x) => x[0]), ['main']);
assert.strictEqual(matchKey(k, `Bearer ${A}`), 'main');
assert.strictEqual(matchKey(k, `Bearer ${B}`), null);
assert.strictEqual(matchKey(k, `Bearer ${A} `), null);          // 예전처럼 정확히 일치만
assert.strictEqual(matchKey(k, `bearer ${A}`), null);
assert.strictEqual(matchKey(k, A), null);
assert.strictEqual(matchKey(k, undefined), null);
assert.strictEqual(matchKey(k, ''), null);
// 빈 NEXT/PREV·짧은 값은 무시
k = buildKeys({ SCRAPER_API_KEY: A, SCRAPER_API_KEY_NEXT: '', SCRAPER_API_KEY_PREV: 'short' });
assert.deepStrictEqual(k.map((x) => x[0]), ['main']);
assert.strictEqual(matchKey(k, 'Bearer short'), null);
assert.strictEqual(matchKey(k, 'Bearer '), null);
// 교체 기간: main + next
k = buildKeys({ SCRAPER_API_KEY: A, SCRAPER_API_KEY_NEXT: B + '\n' });
assert.strictEqual(matchKey(k, `Bearer ${A}`), 'main');
assert.strictEqual(matchKey(k, `Bearer ${B}`), 'next');
assert.strictEqual(matchKey(k, `Bearer ${C}`), null);
// 전환 후: main(새) + prev(옛)
k = buildKeys({ SCRAPER_API_KEY: B, SCRAPER_API_KEY_PREV: A });
assert.strictEqual(matchKey(k, `Bearer ${B}`), 'main');
assert.strictEqual(matchKey(k, `Bearer ${A}`), 'prev');
// 폐기 후
k = buildKeys({ SCRAPER_API_KEY: B, SCRAPER_API_KEY_PREV: '' });
assert.strictEqual(matchKey(k, `Bearer ${A}`), null);
console.log('auth_keys ok');
