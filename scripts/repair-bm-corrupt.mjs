// 修复被写坏的 benchmarks.item：把字符键按顺序拼回 JSON，去掉 saved 后写回。
// 用法（Wayne 手动跑，先停服务；本轮不要对真实 .data 运行）：DATA_DIR=<真实数据目录> node scripts/repair-bm-corrupt.mjs [--apply]
// 默认 dry-run；--apply 才写；写之前先备份整个 db 文件。
// 自测：node scripts/repair-bm-corrupt.mjs --self-test（只跑纯函数，不碰库）
import { copyFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { openDb } from '../server/src/db/index.js';

/** 把 {"0":"{","1":"\"",...} 拼回对象；已经是正常对象/字符串也原样返回 */
export function rebuildBrokenItem(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (!Object.prototype.hasOwnProperty.call(raw, '0')) return { ok: true, json: raw };
    const s = Object.keys(raw).filter((x) => /^\d+$/.test(x)).sort((a, b) => Number(a) - Number(b)).map((k) => raw[k]).join('');
    try { const o = JSON.parse(s); if (!o || typeof o !== 'object') return { ok: false }; const { saved, ...rest } = o; return { ok: true, json: rest }; } catch (_) { return { ok: false }; }
  }
  if (typeof raw !== 'string') return { ok: false };
  try { const o = JSON.parse(raw); if (o && !Object.prototype.hasOwnProperty.call(o, '0')) { const { saved, ...rest } = o; return { ok: true, json: rest }; } } catch (_) {}
  try { const o = JSON.parse(raw); const s = Object.keys(o).filter((x) => /^\d+$/.test(x)).sort((a, b) => Number(a) - Number(b)).map((k) => o[k]).join(''); const r = JSON.parse(s); if (!r || typeof r !== 'object') return { ok: false }; const { saved, ...rest } = r; return { ok: true, json: rest }; } catch (_) { return { ok: false }; }
}

export const isCorruptItem = (raw) => {
  if (raw && typeof raw === 'object') return Object.prototype.hasOwnProperty.call(raw, '0');
  if (typeof raw !== 'string') return false;
  try { const o = JSON.parse(raw); return !!(o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, '0')); }
  catch (_) { return true; }
};

if (process.argv.includes('--self-test')) {
  const sample = JSON.stringify(Object.fromEntries([...JSON.stringify({ id: 'v9', title: '一条好视频', url: 'https://www.douyin.com/video/9', saved: { key: 'k' } })].map((ch, i) => [String(i), ch])));
  console.log(JSON.stringify(rebuildBrokenItem(sample)));
  process.exit(0);
}

const dataDir = process.env.DATA_DIR;
const apply = process.argv.includes('--apply');
if (!dataDir) { console.error('要指定 DATA_DIR（只用临时库，别对真实 .data 跑）'); process.exit(2); }
const file = resolve(dataDir, process.env.DB_FILE || 'app.db');
if (!existsSync(file)) { console.error('找不到数据库文件：' + file); process.exit(2); }
const db = openDb(dataDir, { filename: process.env.DB_FILE || 'app.db' });
const rows = db.all('SELECT id, item FROM benchmarks');
const fixable = [];
for (const r of rows) { if (!isCorruptItem(r.item)) continue; const out = rebuildBrokenItem(r.item); if (out.ok) fixable.push({ id: r.id, json: out.json }); }
console.log(`待修 ${fixable.length} 条${apply ? '（会写库）' : '（dry-run，加 --apply 才写）'}`);
if (!apply) { for (const f of fixable.slice(0, 10)) console.log('  -', f.id, String(f.json.title || '').slice(0, 30)); process.exit(0); }
if (fixable.length) {
  // WAL 模式下仅复制 app.db 会漏数据：先 checkpoint，再连 -wal / -shm 一起备份
  try { db.run('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
  const bak = `${file}.bak-${Date.now()}`;
  try {
    copyFileSync(file, bak);
    for (const ext of ['-wal', '-shm']) { try { copyFileSync(file + ext, bak + ext); } catch (_) {} }
  } catch (e) { console.error('备份失败，退出：' + e.message); process.exit(3); }
  console.log('已备份到 ' + bak);
  for (const f of fixable) { const { saved, ...rest } = f.json; db.run('UPDATE benchmarks SET item=? WHERE id=?', JSON.stringify(rest), f.id); }
  console.log('已修复 ' + fixable.length + ' 条');
}
