// 只读检查：benchmarks.item 有没有被「对字符串展开」写坏（出现 "0":"{" 这类字符键）
// 用法：DATA_DIR=/path/to/data node scripts/check-bm-corrupt.mjs
import { openDb } from '../server/src/db/index.js';

const dataDir = process.env.DATA_DIR;
if (!dataDir) { console.error('要指定 DATA_DIR（只用临时库，别对真实 .data 跑）'); process.exit(2); }
const db = openDb(dataDir, { filename: process.env.DB_FILE || 'app.db' });
const rows = db.all('SELECT id, project_id, item FROM benchmarks');
const bad = [];
for (const r of rows) {
  let corrupt = false;
  if (typeof r.item === 'string') {
    try { const o = JSON.parse(r.item); corrupt = !!(o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, '0')); }
    catch (_) { corrupt = true; }
  }
  if (corrupt) bad.push(r);
}
const byProject = new Map();
for (const r of bad) byProject.set(r.project_id, (byProject.get(r.project_id) || 0) + 1);
console.log(`对标总数 ${rows.length}，疑似写坏 ${bad.length} 条，涉及 ${byProject.size} 条作品`);
for (const [pid, n] of byProject) {
  const p = db.get('SELECT name, state FROM projects WHERE id=?', pid);
  console.log(`- ${pid}｜${p?.name || '（作品已删）'}｜${p?.state || '?'}｜${n} 条`);
}
if (process.env.VERBOSE) for (const r of bad.slice(0, 20)) console.log('  ', r.id, String(r.item).slice(0, 60));
