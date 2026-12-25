// 卡点变装出片后的核对和补换（2026-12-25 D106）。
// 线上 prj_489ae326 / prj_05387fae 连着两次：定妆照和提示词都对，模型在同一次转场只换了姿势没换衣服，后面整体顺延一套、最后一件没出来。
// 整条重做大概率还是漏在同一处，所以：逐套核对 → 只把换错的那一截交给模型重做（参考视频用刚生成的这一截，房间 / 站位 / 动作 / 节奏都沿用）→ 在转场那一帧接回去。
import { join } from 'node:path';
import { detectCuts, ffmpeg, probe, extractFrame, toDataUrl } from '@lj/media';

const r3 = (x) => Math.round(x * 1000) / 1000;
const f2 = (x) => Number(x).toFixed(2);

/** 每次出场看哪一刻（默认正中，避开两头的转场） */
export const checkTimes = (apps, total, r = 0.5) => apps.map((a) => r3(a.start + (Math.min(a.end, total) - a.start) * r));

/** 看图结果 → 每张画面穿的是第几张定妆照（0 起；-1 = 哪张都不像；null = 没给出来，不算错） */
export function parseSeen(data, frames, looks) {
  const out = Array(frames).fill(null);
  for (const x of Array.isArray(data?.frames) ? data.frames : []) {
    const i = Number(x?.frame) - 1, l = Number(x?.look);
    if (Number.isInteger(i) && i >= 0 && i < frames && Number.isInteger(l) && l >= 0 && l <= looks) out[i] = l - 1;
  }
  return out;
}

/**
 * 逐套核对：每次出场抽一帧，问穿的是哪张定妆照（不告诉模型应该是哪张，免得顺着说）。
 * 对不上的再抽另一帧问一次，两次都对不上才算换错。返回换错的出场序号。费用平台承担。
 */
export async function checkOutfits(S, ctx, file, dir, { apps, names, lookFiles, total, only = null, tag = 'a' }) {
  const looks = await Promise.all(lookFiles.map(async (f, i) => ({ url: await toDataUrl(f, { maxEdge: 768 }), label: `定妆照${i + 1}` })));
  const ask = async (ids, r) => {
    const times = checkTimes(apps, total, r);
    const frames = await Promise.all(ids.map(async (i, k) => ({ url: await toDataUrl(await extractFrame(file, times[i], join(dir, `fit_${tag}_${Math.round(r * 100)}_${i}.jpg`), { width: 720 }), { maxEdge: 960 }), label: `画面${k + 1}` })));
    const data = await S.llm(ctx, 'outfitCheck', { looks: names.length, frames: ids.length }, { vision: true, model: S.cfg.vision.qcModel, images: [...looks, ...frames], meta: { expect: ids.map((i) => apps[i].idx + 1), tag }, label: '核对每套衣服', free: true });
    const seen = parseSeen(data, ids.length, names.length);
    return ids.filter((i, k) => seen[k] !== null && seen[k] !== apps[i].idx);
  };
  const first = await ask(only || apps.map((_, i) => i), 0.5);
  return first.length ? ask(first, 0.72) : [];
}

/** 在 t 附近（±0.2 秒）找生成视频真实的转场帧；没有明显转场就用 t 那一帧 */
export function cutFrame(m, t, tol = 0.2) {
  const c = m.cuts.filter((x) => Math.abs(x.t - t) <= tol && x.peak >= Math.max(4, m.base * 3)).sort((a, b) => b.peak - a.peak)[0];
  return c ? c.frame : Math.round(t * m.fps);
}
const measure = (file) => detectCuts(file, { peak: 2, minGap: 0.1 });
/** 成片用到第几帧为止（不含）；多留一帧，合成时按时长裁 */
const usedFrames = (m, total) => Math.min(m.frames, Math.ceil(total * m.fps - 1e-6) + 1);
/** 裁短的作品：参考视频停在下一套出现之前，模型常常早一两帧就切过去，结尾会闪一下别的衣服。返回那次多余转场的帧号 */
export function tailFlash(m, lastStart, total) {
  const end = total * m.fps;
  return m.cuts.find((c) => c.frame >= end - 4 && c.frame < end - 0.01 && c.frame > lastStart * m.fps + 4 && c.peak >= Math.max(8, m.base * 4))?.frame ?? null;
}

/** 要重做哪一截：从第一处换错到最后一处换错；超过 maxSec 秒不自动做，返回 null */
export async function planFix(file, { apps, bad, total, maxSec = 6 }) {
  const m = await measure(file);
  const from = Math.min(...bad), to = Math.max(...bad);
  const part = apps.slice(from, to + 1);
  const starts = part.map((a, i) => (from + i === 0 ? 0 : cutFrame(m, a.start)));
  const last = to === apps.length - 1;
  const end = last ? usedFrames(m, total) : cutFrame(m, part.at(-1).end);
  if (starts.some((s, i) => s >= (starts[i + 1] ?? end))) return null;
  const sec = (end - starts[0]) / m.fps;
  if (sec > maxSec) return null;
  const genSec = Math.max(2, Math.ceil(sec - 1e-3));
  return { from, to, fps: m.fps, start: starts[0], end, content: last ? tailFlash(m, part.at(-1).start, total) ?? end : end, genSec, parts: part.map((a, i) => ({ idx: a.idx, at: r3((starts[i] - starts[0]) / m.fps) })) };
}

/** 参考视频：刚生成的那一截，末尾定格补到要生成的整秒数（万相最少 2 秒） */
export async function buildFixRef(file, plan, out) {
  const n = Math.round(plan.genSec * plan.fps) + 2;
  await ffmpeg(['-i', file, '-an', '-vf', `trim=start_frame=${plan.start}:end_frame=${plan.content},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${n}`, '-frames:v', String(n), '-c:v', 'libx264', '-preset', 'medium', '-crf', '12', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
  return out;
}

const styleLine = (styleText, key) => String(styleText || '').split('\n').find((l) => l.startsWith(`${key}：`))?.slice(key.length + 1).trim() || '';
/** 补换那一截的提示词（2026-12-25 真机试做过的写法）。parts: [{ idx, at }]；looks[idx] = { outfit, styleText }；返回用到的定妆照序号，发图按这个顺序 */
export function fixPrompt({ parts, genSec, looks }) {
  const used = [...new Set(parts.map((x) => x.idx))];
  const pic = (idx) => `@图片${used.indexOf(idx) + 1}`;
  const all = used.length > 1 ? `@图片1~@图片${used.length}` : '@图片1';
  const look = (idx) => [looks[idx].outfit, styleLine(looks[idx].styleText, '发型'), styleLine(looks[idx].styleText, '鞋子')].filter(Boolean).join('；');
  const end = (i) => f2(parts[i + 1]?.at ?? genSec);
  const rows = parts.map((x, i) => (i === 0
    ? `0.00~${end(0)}秒：${pic(x.idx)}的样子（${look(x.idx)}）`
    : `第${i}次转场（@视频1第${f2(x.at)}秒那一次）→ ${f2(x.at)}~${end(i)}秒变成${pic(x.idx)}的样子（${look(x.idx)}）`));
  const prompt = [
    '参考@视频1生成同一条视频，只换人物身上的衣服、发型、妆容、发饰和鞋子，其他全部与@视频1逐帧一致：房间、墙面、窗帘、窗户、家具、摆件、地面、光线和色调，镜头机位和角度、构图、景别，人物在画面中的位置、大小、姿势和动作，以及每一次转场的时刻。',
    `人物是${all}里的同一位女性，长相始终不变；表情和神态照@视频1。${all}只用来定每一套的衣服、发型、妆容、发饰和鞋子，图里的站姿、角度、人物大小和背景都不采用。`,
    `@视频1里人物原来穿的衣服、发型和首饰全部不要保留，按时间换成下面${parts.length > 1 ? `${parts.length}套，按顺序、不跳过` : '这一套'}；衣服的款式、颜色、图案和细节与图片完全一致，图片里没有的图案不要加：`,
    rows.join('；\n') + '。',
    parts.length > 1 ? '每次转场都和@视频1一样，换装就发生在转场的那一帧，时间对齐到帧。画面清晰稳定，人物动作流畅连贯。' : '画面清晰稳定，人物动作流畅连贯。',
  ].join('\n');
  return { prompt, used };
}

/** 把重做的那一截接回去：前后两头还是原来那条，声音不动 */
export async function spliceFix(file, patch, plan, out) {
  const a = await probe(file); const m = plan.end - plan.start;
  const total = Math.round(a.duration * plan.fps);
  const parts = []; const names = [];
  if (plan.start > 0) { parts.push(`[0:v]trim=end_frame=${plan.start},setpts=PTS-STARTPTS,setsar=1[a]`); names.push('[a]'); }
  parts.push(`[1:v]fps=${plan.fps},scale=${a.width}:${a.height}:flags=lanczos,tpad=stop_mode=clone:stop=${m},trim=end_frame=${m},setpts=PTS-STARTPTS,setsar=1[b]`); names.push('[b]');
  if (plan.end < total) { parts.push(`[0:v]trim=start_frame=${plan.end},setpts=PTS-STARTPTS,setsar=1[c]`); names.push('[c]'); }
  await ffmpeg(['-i', file, '-i', patch, '-filter_complex', `${parts.join(';')};${names.join('')}concat=n=${names.length}:v=1:a=0[v]`, '-map', '[v]', '-map', '0:a?', '-c:a', 'copy', '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
  return out;
}

/** 结尾闪了一下别的衣服：从那一帧起定格前一帧。没有就返回 null */
export async function steadyTail(file, lastStart, total, out) {
  const m = await measure(file);
  const at = tailFlash(m, lastStart, total);
  if (at === null) return null;
  const n = usedFrames(m, total);
  await ffmpeg(['-i', file, '-vf', `trim=end_frame=${at},setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop=${n - at}`, '-map', '0:v', '-map', '0:a?', '-c:a', 'copy', '-t', String(r3(n / m.fps)), '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out]);
  return out;
}
