// 「再做一条」复用上一条已经看过的原片（2026-12-25，D103）：原片不再重新下载，AI 看过的结果也不再重看一遍。
// 做法：把上一条「看原视频」任务里和产品 / 要求无关的步骤结果搬到这一条的检查点里（文件一起复制到本作品目录，
// 上一条过期清理时不受影响），后面的流程照常走，命中检查点就直接用。
// 有一样对不上（规则版本变了、文件没了、上一条没看完）就当没有，照常从头看，不会报错。
import { join, basename } from 'node:path';
import { mkdirSync } from 'node:fs';
import { now, j } from '../db/index.js';
import { patchBenchmarkItem } from './fetch-source.js';
import { mapLimit } from './parallel.js';

/** 看原视频的规则（提示词 / 识别逻辑 / 步骤输出的格式）改了就 +1：旧结果不再复用，避免把以前认错的一直带下去 */
export const READ_VERSION = 3; // 2：标题断行改过（2026-12-25）；3：画中画里的字不再当花字（D107）——以前看过的重看一遍

const bad = (o) => o == null || !!o.error;
/** 从上一条的步骤结果里挑能直接用的。type = 这一条的视频类型（看穿搭的口径跟类型走，类型不同就重看） */
export function pickReusable(steps, { type = '' } = {}) {
  const meta = steps.read_meta;
  if (!meta || meta.v !== READ_VERSION || !steps.prep?.sourceKey || !steps.prep.shots?.length) return null;
  const out = { prep: steps.prep };
  for (const k of ['asr', 'asr_cal']) if (Array.isArray(steps[k])) out[k] = steps[k];
  if (!out.asr) delete out.asr_cal;
  // 分轨 / 检查没做成的那种不搬，这一条重新试；分出来了但不够干净的（有 checkKey）照样用
  if (steps.bgm && (typeof steps.bgm === 'string' || steps.bgm.key || steps.bgm.checkKey)) out.bgm = steps.bgm;
  const vis = steps.prep.shots.map((s) => [`vision:${s.index}`, steps[`vision:${s.index}`]]);
  for (const [k, v] of vis) if (!bad(v)) out[k] = v;
  // 文字的编号是按「第几个镜头第几处」排的：有一个镜头要重看，文字位置、出现时间、风格都跟着重来
  if (vis.every(([, v]) => !bad(v))) {
    for (const k of ['textBoxes', 'textTiming']) if (!bad(steps[k])) out[k] = steps[k];
    if (!bad(steps.style)) out.style = steps.style;
  }
  if (type && meta.type === type && steps.looks?.detected && !steps.looks.error) {
    out.looks = steps.looks;
    if (steps.looks_snap?.detected) out.looks_snap = steps.looks_snap;
  }
  // 原片上每条字的位置（只有用自己口播稿的作品有）：和「用到第几秒」有关，对得上才用（analyze.js 里判断）
  if (steps.overlays && meta.useLen > 0) out.overlays_prev = { useLen: meta.useLen, data: steps.overlays };
  return out;
}

/** 找上一条：同一个账号、同一条原片 */
function previous(S, p, item) {
  const from = item?.reuse;
  if (!from?.projectId || S.cfg.analyze?.reuse === false) return null;
  const bm = S.db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=? AND account_id=?', from.benchmarkId, from.projectId, p.account_id);
  const it = bm && (j(bm.item, {}) || {});
  if (!it || !it.id || it.id !== item.id) return null;
  return { pid: from.projectId, bid: bm.id, item: it, prefix: `${S.keyPrefix(p.account_id, from.projectId)}/bm_${it.id}` };
}

/** 复制文件到本作品目录（存储没有「直接复制」，走一次下载 + 上传，都在国内机房，比重新下原片快得多） */
async function copyKeys(S, pairs) {
  const dir = S.tmpDir('reuse');
  try {
    await mapLimit(pairs, 6, async ([from, to], i) => {
      const f = join(dir, String(i), basename(from));
      mkdirSync(join(dir, String(i)), { recursive: true });
      await S.storage.download(from, f);
      await S.storage.put(to, f);
    });
  } finally { S.rmTmp(dir); }
}

/** 只复用存好的原片和封面（确认页用）。返回 saved；没有可用的返回 null */
export async function reuseSource(S, ctx, p, bm, item, prefix) {
  const prev = previous(S, p, item);
  const from = prev?.item?.saved;
  if (!from?.key?.startsWith(`${prev.prefix}/`)) return null;
  const to = (k) => prefix + k.slice(prev.prefix.length);
  try {
    const cover = from.coverKey?.startsWith(`${prev.prefix}/`) ? from.coverKey : null;
    await copyKeys(S, [from.key, cover].filter(Boolean).map((k) => [k, to(k)]));
    const saved = { key: to(from.key), coverKey: cover ? to(cover) : null, at: now(), via: 'reuse' };
    patchBenchmarkItem(S, bm.id, (cur) => ({ ...cur, saved }));
    ctx.log('原视频上次存过，直接拿来用');
    return saved;
  } catch (e) { ctx.warn(`上次存的原视频拿不到了，重新下载：${e.message}`); return null; }
}

/** 开始看原视频前：把上一条看过的结果搬过来。返回搬了哪些步骤（没搬返回 null） */
export async function seedFromPrevious(S, ctx, p, bm, item, prefix) {
  if (S.queue.getStep(ctx.job.id, 'prep')) return null; // 已经看到一半的（重试 / 重启续跑）不动
  const prev = previous(S, p, item);
  if (!prev) return null;
  const job = S.db.get("SELECT id FROM jobs WHERE project_id=? AND type='analyze_benchmark' AND status='succeeded' AND json_extract(payload,'$.benchmarkId')=? ORDER BY finished_at DESC LIMIT 1", prev.pid, prev.bid);
  if (!job) return null;
  const steps = Object.fromEntries(S.db.all("SELECT step_key, output FROM job_steps WHERE job_id=? AND status='done'", job.id).map((r) => [r.step_key, j(r.output, null)]));
  const type = p.settings?.videoType || item.videoTypeAuto?.key || '';
  const pick = pickReusable(steps, { type });
  if (!pick) return null;
  try {
    // 结果里提到的每个文件都换成本作品目录下的路径，文件一起复制；有一个拿不到就整套不用
    const own = new RegExp(`"(${prev.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^"\\\\]*)"`, 'g');
    const keys = new Set();
    const moved = Object.entries(pick).map(([k, v]) => [k, JSON.parse(JSON.stringify(v).replace(own, (_, key) => { keys.add(key); return JSON.stringify(prefix + key.slice(prev.prefix.length)); }))]);
    if (!moved.find(([k]) => k === 'prep')[1].sourceKey.startsWith(`${prefix}/`)) return null; // 原片不在上一条的目录里（很早以前的作品）
    // 确认页已经复制过原片和封面的，不再复制第二遍
    const have = [item.saved?.key, item.saved?.coverKey];
    await copyKeys(S, [...keys].map((k) => [k, prefix + k.slice(prev.prefix.length)]).filter(([, to]) => !have.includes(to)));
    const man = moved.find(([k]) => k === 'prep')[1];
    S.db.tx(() => { for (const [k, v] of moved) S.queue.setStep(ctx.job.id, k, 'done', v); });
    patchBenchmarkItem(S, bm.id, (cur) => (cur.saved?.key ? null : { ...cur, saved: { key: man.sourceKey, coverKey: man.coverKey || null, at: now(), via: 'reuse' } }));
    ctx.log(`这条原片上次看过了，直接用上次的结果${pick.looks ? '' : '，只补看这次需要的'}`);
    return moved.map(([k]) => k);
  } catch (e) { ctx.warn(`上次看过的结果拿不全，重新看一遍：${e.message}`); return null; }
}
