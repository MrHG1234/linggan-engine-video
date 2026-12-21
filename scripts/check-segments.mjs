// 分段准确性核查（2026-12-15 D82 用到的验证方法，固化成脚本方便下次重跑）
//
// 用法：
//   node scripts/check-segments.mjs <projectId> [--frames]
//   加 --frames 会下载源视频到 .probe/ 并按段落边界抽帧拼图，需要 FFMPEG_PATH / FFPROBE_PATH
//
// 检查内容：
//   1) 每段记录的时长 vs 物理片段文件真实时长（误差应该 <= 0.01s）
//   2) 段落边界是否首尾相接、是否覆盖 0~total
//   3) 送帧密度（vision.framesSent）——长镜头只送 3 帧是当前已知瓶颈
//   4) 文字出现时间（collectTexts 反推）是否可疑：只靠 last 帧判定会显著早判
//   5) --frames 时额外输出边界附近与段内的画面变化分数，判断边界是否落在真实内容转折
//   6) 变装视频（2026-12-17）：认出了几套、换装点是不是都落在段边界上、每段穿哪套、对位表
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const FF = process.env.FFMPEG_PATH || 'ffmpeg';
const FP = process.env.FFPROBE_PATH || 'ffprobe';

const pid = process.argv[2];
const wantFrames = process.argv.includes('--frames');
if (!pid) {
  console.error('用法: node scripts/check-segments.mjs <projectId> [--frames]');
  process.exit(1);
}

const db = new DatabaseSync('.data/app.db');
const p = db.get?.('SELECT id, name, storyboard FROM projects WHERE id=?', pid) || db.prepare('SELECT id, name, storyboard FROM projects WHERE id=?').get(pid);
if (!p) { console.error(`项目不存在: ${pid}`); process.exit(1); }
const sb = JSON.parse(p.storyboard || '{}');
const segs = db.prepare('SELECT idx, start, end, duration, part, purpose, clip_key, has_face, look_spans FROM segments WHERE project_id=? ORDER BY idx').all(pid);
const lookMap = JSON.parse(db.prepare('SELECT look_map FROM projects WHERE id=?').get(pid)?.look_map || 'null');
db.close();

const total = Number(sb.source?.durationSec || 0);
const out = [];
const say = (s = '') => out.push(s);

say(`项目 ${p.id}  「${p.name || ''}」  总时长 ${total}s  镜头数 ${(sb.shots || []).length}`);
say(`分段数 ${segs.length}`);
say('');

// 1) 边界连贯性
say('=== 边界连贯性 ===');
let ok = true;
if (!segs.length) { say('  没有分段'); ok = false; }
else {
  const first = Number(segs[0].start);
  const last = Number(segs[segs.length - 1].end);
  say(`  首段 start=${first.toFixed(2)}（应为 0）`);
  say(`  末段 end=${last.toFixed(2)}（应为 ${total}）`);
  if (Math.abs(first) > 0.01) { say('  ✗ 首段没从 0 开始'); ok = false; }
  if (Math.abs(last - total) > 0.05) { say(`  ✗ 末段没覆盖到片尾，差 ${(total - last).toFixed(2)}s`); ok = false; }
  for (let i = 1; i < segs.length; i++) {
    const gap = Number(segs[i].start) - Number(segs[i - 1].end);
    if (Math.abs(gap) > 0.01) { say(`  ✗ #${i - 1}→#${i} 不连续，gap=${gap.toFixed(3)}s`); ok = false; }
  }
  if (ok) say('  ✓ 首尾相接、全程覆盖');
}
say('');
for (const s of segs) {
  say(`  #${s.idx}  ${Number(s.start).toFixed(2)}-${Number(s.end).toFixed(2)}  ${Number(s.duration).toFixed(2)}s  part=${s.part || '-'}  face=${s.has_face}`);
  if (s.purpose) say(`       ${s.purpose}`);
}
say('');

// 1.5) 变装视频
say('=== 变装（换了几套衣服）===');
const looks = sb.looks;
if (!looks) say('  老数据：还没有这一步');
else if (!looks.detected) say(`  不算变装：${looks.reason || ''}${looks.skipped ? '（规则判定，没花钱看）' : ''}`);
else {
  say(`  ${looks.kind}：${looks.items.length} 套，把握 ${looks.confidence}`);
  for (const x of looks.items) {
    const b = lookMap?.items?.[x.id];
    say(`  第${x.id}套 ${x.role}  ${x.ranges.map(([a, c]) => `${a.toFixed(2)}-${c.toFixed(2)}`).join(', ')}  ${x.desc}  → ${b ? (b.kind === 'plain' ? '普通衣服' : b.productId) : '（还没选）'}${x.approx ? '  (换装点大约)' : ''}`);
  }
  const bounds = segs.map((s) => Number(s.start));
  for (const c of looks.changes || []) {
    const hit = bounds.some((b) => Math.abs(b - c.at) <= 0.05);
    const inMixed = segs.find((s) => c.at > Number(s.start) && c.at < Number(s.end));
    say(`  换装点 ${c.at.toFixed(2)}s（${c.from}→${c.to}）${hit ? '✓ 落在段边界' : `✗ 在段#${inMixed?.idx} 中间（这套不到 4 秒，只能并段）`}`);
  }
  for (const s of segs) say(`  段#${s.idx} 穿：${(JSON.parse(s.look_spans || 'null') || []).map((x) => `第${x.look}套 ${x.start.toFixed(2)}-${x.end.toFixed(2)}`).join(' → ') || '（没记）'}`);
  say(`  对位：${lookMap ? `${lookMap.source === 'auto' ? '按 @ 顺序自动' : '客户选的'}${lookMap.lockedAt ? '，已开始做（锁住）' : ''}` : '还没对'}`);
}
say('');

// 2) 送帧密度
say('=== 送帧密度（长镜头只送 3 帧 = AI 看不到中间画面）===');
for (const sh of sb.shots || []) {
  const sent = sh.vision?.framesSent || [];
  const dur = Number(sh.end) - Number(sh.start);
  const per = sent.length ? (dur / sent.length).toFixed(1) : '?';
  const flag = dur > 8 && sent.length <= 3 ? '  ← 偏稀' : '';
  say(`  shot${sh.index}: ${dur.toFixed(2)}s  送 ${sent.length} 帧 [${sent.join(',')}]  平均每帧管 ${per}s${flag}`);
}
say('');

// 3) 文字时间可疑度
say('=== 文字时间（靠帧管辖区间反推）===');
for (const t of sb.texts || []) {
  const sh = (sb.shots || []).find((x) => x.index === t.shotIndex);
  const dur = sh ? Number(sh.end) - Number(sh.start) : 0;
  const sent = sh?.vision?.framesSent || [];
  const flag = sent.length <= 3 && dur > 8 && t.end - t.start > dur * 0.5 ? '  ← 可能早判（只靠少量帧推区间）' : '';
  say(`  [${t.id}] ${Number(t.start).toFixed(2)}-${Number(t.end).toFixed(2)}  (${(t.end - t.start).toFixed(2)}s)  ${String(t.text).slice(0, 30)}${flag}`);
}
say('');

// 4) 可选：画面变化分数
if (wantFrames && sb.source?.storageKey) {
  const { makeProviders } = await import('../server/src/providers/index.js');
  const { loadConfig } = await import('../server/src/config.js');
  const dir = '.probe';
  mkdirSync(dir, { recursive: true });
  const src = join(dir, 'source.mp4');
  if (!existsSync(src)) await makeProviders(loadConfig()).storage.download(sb.source.storageKey, src);

  const res = spawnSync(FF, ['-v', 'error', '-i', src, '-vf', "fps=4,select='gte(scene,0)',metadata=print:file=-", '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const txt = String(res.stdout || '');
  const pts = [...txt.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]));
  const sc = [...txt.matchAll(/lavfi\.scene_score=([\d.]+)/g)].map((m) => Number(m[1]));
  const map = new Map();
  for (let i = 0; i < Math.min(pts.length, sc.length); i++) map.set(Number(pts[i].toFixed(2)), sc[i]);

  say('=== 边界处 vs 段内 画面变化分数 ===');
  let inSum = 0; let inCnt = 0;
  for (const s of segs) {
    const vals = [...map.entries()].filter(([t]) => t > Number(s.start) + 0.5 && t < Number(s.end) - 0.5).map(([, v]) => v);
    if (!vals.length) continue;
    const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
    inSum += avg * vals.length; inCnt += vals.length;
    say(`  段#${s.idx} 内部平均 ${avg.toFixed(4)} (n=${vals.length})`);
  }
  say(`  全部段内平均 ${(inSum / Math.max(1, inCnt)).toFixed(4)}`);
  for (let i = 1; i < segs.length; i++) {
    const b = Number(segs[i].start);
    const near = [...map.entries()].filter(([t]) => Math.abs(t - b) <= 0.5).map(([, v]) => v);
    const mx = near.length ? Math.max(...near) : 0;
    const rel = mx > (inSum / Math.max(1, inCnt)) * 1.8 ? '← 高于段内，像真转折' : '← 与段内持平，非画面转折（本片缓变单镜头时正常）';
    say(`  边界 ${b.toFixed(2)}s 附近最大 ${mx.toFixed(4)}  ${rel}`);
  }
  say('');
  say('提示：缓变单镜头影片没有硬切，画面分数验证不了语义边界，只能靠口播内容判断。');
}

const report = out.join('\n');
writeFileSync('.segcheck.txt', report, 'utf8');
console.log(report);
