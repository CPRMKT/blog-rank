// 서버 밖 백업 사본 확인(복구 시험) — PC 에서 돈다. DB·네이버·서버 어디에도 쓰지 않는다(파일 읽기만).
//
//   node verify_backup.mjs <사본 폴더> [--deep=3] [--sample=20] [--out=<결과 json>] [--dates=YYYY-MM-DD,...]
//
// 1) 전체 파일: .zst 를 풀어 sha256 이 .meta.json 의 sha256 과 같은지, 줄 수가 meta.rows 와 같은지 본다.
// 2) 깊은 확인(기본 3일: 최근·한 달 전·가장 오래된 날): 각 날짜에서 무작위 20행을 뽑아 결과 json 에 적는다.
//    이 20행을 DB 와 대조하는 일은 DB 읽기 권한이 있는 쪽(클로드 MCP 읽기 조회)이 한다.
//    PC 에는 DB 비밀번호·키를 두지 않는다.
// Node 22.15+ (zlib.zstdDecompressSync) 필요.
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import crypto from 'crypto';

const dir = process.argv[2];
const arg = (k, d) => { const h = process.argv.find((a) => a.startsWith(`--${k}=`)); return h ? h.slice(k.length + 3) : d; };
if (!dir || !fs.existsSync(dir)) { console.log('사용: node verify_backup.mjs <사본 폴더>'); process.exit(2); }
if (typeof zlib.zstdDecompressSync !== 'function') { console.log('이 Node 에는 zstd 가 없습니다(22.15 이상 필요)'); process.exit(2); }
const DEEP = parseInt(arg('deep', '3'), 10);
const SAMPLE = parseInt(arg('sample', '20'), 10);

const dates = fs.readdirSync(dir).map((f) => (f.match(/^place_rankings_(\d{4}-\d\d-\d\d)\.jsonl\.zst$/) || [])[1]).filter(Boolean).sort();
const result = { folder: path.resolve(dir), checked_at: new Date().toISOString(), files: dates.length, ok: 0, bad: [], rows: 0, deep: [] };
const lines = {};
for (const d of dates) {
  const metaPath = path.join(dir, `place_rankings_${d}.meta.json`);
  let meta = null; try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
  if (!meta) { result.bad.push({ date: d, why: 'meta 없음' }); continue; }
  let buf;   // 깨진 파일은 예외로 죽지 않고 '문제'로 기록(2026-12-11)
  try { buf = zlib.zstdDecompressSync(fs.readFileSync(path.join(dir, `place_rankings_${d}.jsonl.zst`))); }
  catch (e) { result.bad.push({ date: d, why: `압축 해제 실패(${e.message})` }); continue; }
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const ls = buf.toString('utf8').split('\n').filter(Boolean);
  if (sha !== meta.sha256 || ls.length !== meta.rows) { result.bad.push({ date: d, why: `sha ${sha === meta.sha256 ? '일치' : '불일치'}, 줄 ${ls.length}/${meta.rows}` }); continue; }
  result.ok++; result.rows += ls.length; lines[d] = { ls, meta };
}

// 깊은 확인 날짜: 지정 없으면 최근·30일 전 근처·가장 오래된 날
let pick = arg('dates', '') ? arg('dates').split(',') : [];
const okDates = dates.filter((d) => lines[d]);
// 2026-12-11 승인: 확인 통과한 파일이 하나도 없으면 깊은 확인을 건너뛴다(전부 깨졌을 때 날짜 계산에서 죽던 것)
if (!okDates.length) console.log('확인 통과한 파일이 없어 깊은 확인을 건너뜁니다');
if (!pick.length && okDates.length) {
  const ok = okDates;
  const newest = ok[ok.length - 1], oldest = ok[0];
  const target = new Date(Date.parse(newest) - 30 * 86400000).toISOString().slice(0, 10);
  const month = ok.reduce((a, d) => (Math.abs(Date.parse(d) - Date.parse(target)) < Math.abs(Date.parse(a) - Date.parse(target)) ? d : a), ok[0]);
  pick = [...new Set([newest, month, oldest])].slice(0, DEEP);
}
for (const d of pick) {
  const x = lines[d]; if (!x) { result.deep.push({ date: d, why: '확인 통과한 파일 없음' }); continue; }
  const idx = new Set(); while (idx.size < Math.min(SAMPLE, x.ls.length)) idx.add(crypto.randomInt(x.ls.length));
  const rows = [...idx].map((i) => JSON.parse(x.ls[i])).map((r) => ({ id: r.id, keyword: r.keyword, checked_date: r.checked_date, rank: r.rank, place_id: r.place_id, name: r.name, visitor_reviews: r.visitor_reviews, blog_reviews: r.blog_reviews, saves: r.saves }));
  result.deep.push({ date: d, rows_file: x.ls.length, rows_meta: x.meta.rows, db_rows_at_backup: x.meta.db_rows_at_check, sha256: x.meta.sha256, sample: rows });
}
const out = arg('out', path.join(dir, `verify-${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Seoul' }).format(new Date())}.json`));
fs.writeFileSync(out, JSON.stringify(result, null, 1));
console.log(`파일 ${result.files}개 중 확인 통과 ${result.ok}개, 문제 ${result.bad.length}개, 총 ${result.rows.toLocaleString()}행`);
for (const b of result.bad) console.log(`  ✗ ${b.date} ${b.why}`);
for (const x of result.deep) console.log(`  깊은 확인 ${x.date}: ${x.rows_file ?? '-'}행(meta ${x.rows_meta ?? '-'}, 백업 당시 DB ${x.db_rows_at_backup ?? '-'}), 무작위 ${x.sample ? x.sample.length : 0}행 → ${path.basename(out)}`);
// 받은 백업 파일이 0개이거나 통과가 0개면 성공으로 치지 않는다
process.exit(result.bad.length || !result.ok ? 1 : 0);
