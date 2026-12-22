// 口播作品「无字版 + 系统加字」（D98，2026-12-20 用户定：口播类视频以后都生成无字版，字由系统照原片自动加）
//   1. 看原视频：recordOverlays —— 每 0.5 秒一帧，专用 OCR 标字（框准）+ 视觉模型标类别 / 颜色 / 箭头贴纸彩带，合并成「哪段时间、哪个框」
//   2. 生成前：eraseBoxesFor —— 按这些框把参考视频里的字擦掉（字幕那一条整段统一擦），模型看不到字就不会画字
//   3. 合成时：buildTextPlan —— 字幕时间按新片里人物实际说话的停顿；标题 / 花字 / 标签照原片的位置样式；箭头对准新片里的产品；彩带照原片
//              burnPlan —— 按计划把字、箭头、标签图标烧进无字版（网站上的成片）；同一份计划也用来出剪映工程
// 12-19 / 12-20 珠宝口播试做验证过（d97 试做脚本）：无字版口播一字不差、画面最顺；擦字用 OCR 紧框 + 一条字幕带，糊痕最小。
import { join } from 'node:path';
import { writeFileSync, existsSync, statSync } from 'node:fs';
import { extractFrameStrip, ffmpeg, probe, toDataUrl, escapeFilterPath } from '@lj/media';
import { AppError, ERR } from '@lj/shared';

export const OVERLAY_V = 1;
const STEP = 0.5;
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const clamp01 = (x) => Math.max(0, Math.min(1, Number(x) || 0));

/** 限并发跑一批（保持输入顺序）。看原视频里逐帧的视觉 / OCR 调用都用它压住峰值，别把上游打爆。 */
async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  let err = null;
  const worker = async () => {
    while (i < list.length && !err) {
      const k = i++;
      try { out[k] = await fn(list[k], k); } catch (e) { if (!err) err = e; return; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
  if (err) throw err;
  return out;
}

// —— 1. 看原视频：精确记录原片上后期加的东西 ——

/** OCR 输出：字段名不固定（bbox_2d / bbox_3d / …），每条取第一个 4 个数的数组（0~1000）；有一条不合格整帧作废 → null（上层重问） */
export function parseOcr(text) {
  const s = String(text || '');
  const m = s.match(/\[[\s\S]*\]/);
  if (!m) return s.trim() ? null : [];
  let raw;
  try { raw = JSON.parse(m[0]); } catch { return null; }
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const x of raw) {
    if (!x || typeof x !== 'object') return null;
    const b = Object.values(x).find((v) => Array.isArray(v) && v.length === 4 && v.every((n) => Number.isFinite(Number(n))));
    if (!b) return null;
    const [x0, y0, x1, y1] = b.map(Number);
    if (!(x1 > x0 && y1 > y0)) return null;
    out.push({ text: String(x.text || ''), box: [x0, y0, x1, y1].map((v) => clamp01(v / 1000)) });
  }
  return out;
}

export const iou = (p, q) => {
  const x0 = Math.max(p[0], q[0]), y0 = Math.max(p[1], q[1]), x1 = Math.min(p[2], q[2]), y1 = Math.min(p[3], q[3]);
  const i = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const u = (p[2] - p[0]) * (p[3] - p[1]) + (q[2] - q[0]) * (q[3] - q[1]) - i;
  return u > 0 ? i / u : 0;
};
const center = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
const inside = (a, b, tol = 0.03) => a[0] >= b[0] - tol && a[1] >= b[1] - tol && a[2] <= b[2] + tol && a[3] <= b[3] + tol;
const area = (b) => (b[2] - b[0]) * (b[3] - b[1]);
// 彩带要模型明说是彩带 / 纸屑 / 礼花才算（12-20 线上：原片贴上去的产品小图被当成彩带，一条片子加了 8 次）；产品图 / 画中画不擦也不加
const normKind = (k) => (/字幕/.test(k) ? '字幕' : /标题/.test(k) ? '标题' : /标签/.test(k) ? '标签' : /箭头/.test(k) ? '箭头' : /彩带|纸屑|礼花|撒花/.test(k) ? '彩带' : /产品图|画中画|产品小图/.test(k) ? '产品图' : /贴纸|表情|特效/.test(k) ? '贴纸' : '花字');
const visBox = (b) => (Array.isArray(b) && b.length === 4 ? b.map((v) => clamp01(Number(v) / 1000)) : null);

/**
 * 一帧的结果：OCR 字行配上视觉模型给的类别 / 颜色；视觉模型标的箭头、小贴纸、大面积彩带（不擦，当特效）；标签左边的小图标（OCR 字行左边空出来的那块）
 * @returns [{ t, kind, text, box:[x0,y0,x1,y1] 0~1, color, stroke }]
 */
export function frameLines(t, ocr = [], vis = []) {
  const items = (vis || []).map((it) => ({ ...it, kind: normKind(String(it.kind || '')), box: visBox(it.box) })).filter((it) => it.box && area(it.box) > 0);
  const out = [];
  for (const l of ocr) {
    const m = items.filter((it) => !['箭头', '贴纸', '彩带', '产品图'].includes(it.kind)).map((it) => ({ it, s: Math.max(iou(l.box, it.box), inside(l.box, it.box) ? 0.5 : 0) })).sort((a, b) => b.s - a.s)[0];
    const kind = m && m.s > 0.15 ? m.it.kind : (l.box[1] > 0.72 ? '字幕' : '花字');
    out.push({ t, kind, text: l.text, box: l.box, color: m?.it.color || '', stroke: m?.it.stroke || '' });
  }
  for (const it of items) {
    if (it.kind === '标签') {
      const ins = ocr.filter((l) => inside(l.box, it.box)).map((l) => l.box);
      if (ins.length) {
        const u = [Math.min(...ins.map((b) => b[0])), Math.min(...ins.map((b) => b[1])), Math.max(...ins.map((b) => b[2])), Math.max(...ins.map((b) => b[3]))];
        const iconW = Math.min(0.09, (u[3] - u[1]) * 1.1);
        if (u[0] - it.box[0] > 0.015) out.push({ t, kind: '图标', text: '', box: [Math.max(it.box[0], u[0] - iconW), u[1] - 0.008, u[0], u[3] + 0.008], color: '', stroke: '' });
      }
    } else if (it.kind === '箭头') out.push({ t, kind: '箭头', text: '', box: it.box, color: it.color || '#E81C24', stroke: '' });
    else if (it.kind === '彩带') out.push({ t, kind: '彩带', text: '', box: it.box, color: '', stroke: '' });
    else if (it.kind === '贴纸' && area(it.box) <= 0.04) out.push({ t, kind: '贴纸', text: '', box: it.box, color: '', stroke: '' });
  }
  return out;
}

const similar = (a, b) => {
  if (!a || !b) return true;
  const sa = new Set([...a]); const n = [...b].filter((c) => sa.has(c)).length;
  return n / Math.max(1, Math.min(a.length, b.length)) >= 0.5;
};
/** 相邻帧同一处合并成一段时间（缺一帧也能接上）：同类、框重叠、字差不多（字幕只看框） */
export function mergeTracks(lines, step = STEP) {
  const tracks = [];
  for (const l of [...lines].sort((a, b) => a.t - b.t)) {
    const near = (k) => { const [ax, ay] = center(k.lastBox || k.box), [bx, by] = center(l.box); return Math.hypot(ax - bx, ay - by) < 0.15; };
    const tr = tracks.find((k) => k.kind === l.kind && l.t - k.last <= 2 * step + 0.01 && (iou(k.box, l.box) > 0.3 || (['箭头', '彩带'].includes(l.kind) && near(k))) && (l.kind === '字幕' || similar(k.text, l.text)));
    if (tr) {
      tr.last = l.t; tr.lastBox = l.box;
      tr.box = [Math.min(tr.box[0], l.box[0]), Math.min(tr.box[1], l.box[1]), Math.max(tr.box[2], l.box[2]), Math.max(tr.box[3], l.box[3])];
      if (l.text && l.text.length > (tr.text || '').length) tr.text = l.text;
      tr.color = tr.color || l.color; tr.stroke = tr.stroke || l.stroke;
    } else tracks.push({ kind: l.kind, text: l.text, first: l.t, last: l.t, box: [...l.box], color: l.color, stroke: l.stroke });
  }
  return tracks.map((k, i) => ({ id: `ov${i + 1}`, kind: k.kind, text: k.text || '', box: k.box.map(r3), start: r3(Math.max(0, k.first - step / 2)), end: r3(k.last + step / 2), color: k.color || '', stroke: k.stroke || '' }));
}

/**
 * 看原视频那一步调用：返回 { v, step, tracks }；失败不挡流程（返回 null，生成前退回按原来的文字框擦）
 * aborted（2026-12-22）：可选回调，主链路失败 / 被取消后返回 true；在发出下一批看图 / 下一帧 OCR 前检查，取消错误照常往外抛
 */
export async function recordOverlays(S, ctx, { src, end, dir, label = '看原视频', aborted = null }) {
  const checkAbort = () => { if (aborted?.()) throw new AppError(ERR.CANCELLED, '任务已取消'); };
  checkAbort();
  const info = await probe(src);
  const len = Math.min(Number(end) || info.duration, info.duration);
  const step = Math.max(STEP, len / 120);
  const start = Math.min(0.1, len / 2);
  const ow = 504, oh = Math.max(28, Math.round((ow * (info.height || 1920)) / (info.width || 1080) / 28) * 28);
  // 2026-12-21 提速：原来每帧起 2 个 ffmpeg（抽帧 + 缩放到 504×oh），一条 60 秒的片子就是 240 个进程，
  // 时间几乎全花在进程启动上。改成一次解码、split 出两套图：看类别用 540 宽，OCR 用 504×oh（28 的整数倍）。
  const strip = await extractFrameStrip(src, join(dir, 'ov'), { start, step, variants: [{ name: 'f', width: 540 }, { name: 'o', width: ow, height: oh }] }).catch((e) => {
    ctx.warn(`原片这一遍抽帧失败：${e.message}`);
    return [];
  });
  if (!strip.length) return null;
  const frames = strip.map((x) => ({ t: r3(x.t), f: x.f, o: x.o }));
  // 视觉模型：5 帧一批标类别 / 颜色 / 箭头贴纸，默认 3 批同时跑（原来是串行）
  const vis = new Map();
  const visLimit = Math.max(1, Number(S.cfg.vision?.overlayConcurrency) || 3);
  const batches = [];
  for (let i = 0; i < frames.length; i += 5) batches.push(frames.slice(i, i + 5));
  // 2026-12-22 A1：每帧的图只转一次 dataURL（视觉用 f、OCR 用 o；同一个文件被两路用到也只转一次），
  // OCR 重试直接复用同一个 Promise；转换失败时从表里删掉，重试会重新转。
  const frameUrls = new Map();
  const frameUrl = (file, maxEdge = 960) => {
    const k = `${file}|${maxEdge}`;
    let p = frameUrls.get(k);
    if (!p) {
      p = toDataUrl(file, { maxEdge }).catch((e) => { frameUrls.delete(k); throw e; });
      frameUrls.set(k, p);
    }
    return p;
  };
  // 2026-12-22 提速：看图（类别/颜色）和 OCR（读字框）互不依赖，原来是一整段等完再跑下一整段；
  // 现在两路同时发，各用自己的并发上限。合并（frameLines）等两路都回来之后再做，语义不变。
  const visionJob = mapLimit(batches, visLimit, async (batch) => {
    try {
      checkAbort();
      const images = await Promise.all(batch.map(async (x) => ({ url: await frameUrl(x.f), label: `第 ${x.t} 秒` })));
      const r = await S.llm(ctx, 'overlayLocate', { times: batch.map((x) => x.t) }, { vision: true, images, label });
      (r?.frames || []).forEach((fr, k) => { const t = Number(fr?.t); const key = Number.isFinite(t) ? batch.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a)).t : batch[k]?.t; if (key != null) vis.set(key, fr.items || []); });
    } catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e; ctx.warn(`第 ${batch[0].t} 秒起这几帧的文字类别没认出来：${e.message}`); }
  });
  // OCR：一帧一次，格式不对重问（最多 3 次）；并发 = overlayConcurrency×2（读字比看图轻，可以多放几个）
  let miss = 0;
  const ocrOne = async (fr) => {
    let ocr = null;
    for (let k = 0; k < 3 && ocr === null; k++) {
      try {
        checkAbort();
        const txt = await S.llm(ctx, 'overlayOcr', {}, { vision: true, json: false, model: S.cfg.vision?.ocrModel, images: [{ url: await frameUrl(fr.o) }], label });
        ocr = parseOcr(txt);
      } catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e; ocr = null; }
    }
    if (ocr === null) { miss++; ocr = []; }
    return ocr;
  };
  const [, gotOcr] = await Promise.all([visionJob, mapLimit(frames, visLimit * 2, ocrOne)]);
  checkAbort();
  const lines = [];
  for (const [i, fr] of frames.entries()) lines.push(...frameLines(fr.t, gotOcr[i] || [], vis.get(fr.t) || []));
  if (miss) ctx.warn(`有 ${miss} 帧的文字位置没读出来（前后帧会补上）`);
  const tracks = mergeTracks(lines, step);
  ctx.log(`原片上的字和贴纸：${tracks.filter((x) => x.kind === '字幕').length} 处字幕、${tracks.filter((x) => /标题|花字/.test(x.kind)).length} 处标题花字、${tracks.filter((x) => x.kind === '标签').length} 处产品标签、${tracks.filter((x) => x.kind === '箭头').length} 个箭头${tracks.some((x) => x.kind === '彩带') ? '、彩带特效' : ''}`);
  return { v: OVERLAY_V, step, tracks, at: Date.now() };
}

// —— 2. 生成前：参考视频擦字 ——

/** 某一段（from~to 秒，原片时间）要擦的框（相对这一段的时间）：字幕那条整段统一擦；彩带不擦（面积大、擦了全是糊痕，交给提示词） */
export function eraseBoxesFor(tracks = [], from = 0, to = Infinity, pad = 0.008) {
  const inSeg = tracks.filter((k) => k.end > from && k.start < to);
  const subs = inSeg.filter((k) => k.kind === '字幕');
  const out = [];
  if (subs.length) {
    const b = [Math.min(...subs.map((k) => k.box[0])), Math.min(...subs.map((k) => k.box[1])), Math.max(...subs.map((k) => k.box[2])), Math.max(...subs.map((k) => k.box[3]))];
    out.push({ box: b, start: 0, end: to - from });
  }
  for (const k of inSeg.filter((x) => x.kind !== '字幕' && x.kind !== '彩带')) out.push({ box: k.box, start: Math.max(0, k.start - from - 0.15), end: Math.min(to - from, k.end - from + 0.15) });
  return out.map(({ box, start, end }) => ({ x: clamp01(box[0] - pad), y: clamp01(box[1] - pad), w: Math.min(1, box[2] - box[0] + 2 * pad), h: Math.min(1, box[3] - box[1] + 2 * pad), start: r3(start), end: r3(end) }));
}

// —— 3. 合成：字幕花字计划 ——

const COLOR_WORDS = [[/黄/, '#FFDC00'], [/红/, '#FF3B30'], [/橙/, '#FF8A00'], [/粉/, '#FF6FA8'], [/绿/, '#34C759'], [/蓝/, '#2F80ED'], [/紫/, '#A259FF'], [/白/, '#FFFFFF'], [/黑/, '#000000']];
export const colorOf = (s, dflt) => { const t = String(s || ''); if (/^#[0-9a-f]{6}$/i.test(t)) return t.toUpperCase(); const hit = COLOR_WORDS.find(([re]) => re.test(t)); return hit ? hit[1] : dflt; };

/** 一段口播里按停顿给字幕分时间：按字数比例摊，再把分界吸到最近的停顿（±0.6 秒） */
export function timeChunks(chunks, { start, end, pauses = [] }) {
  const w = chunks.map((c) => [...String(c.text || '')].length + 1.2);
  const total = w.reduce((a, b) => a + b, 0) || 1;
  const mids = pauses.map((s) => (s[0] + s[1]) / 2).filter((m) => m > start + 0.3 && m < end - 0.3);
  const bounds = [start];
  let acc = 0;
  for (let i = 0; i < chunks.length - 1; i++) {
    acc += w[i];
    let b = start + ((end - start) * acc) / total;
    const near = mids.filter((m) => Math.abs(m - b) < 0.6).sort((x, y) => Math.abs(x - b) - Math.abs(y - b))[0];
    if (near && near > bounds[bounds.length - 1] + 0.5) b = near;
    bounds.push(b);
  }
  bounds.push(end);
  return chunks.map((c, i) => ({ ...c, start: r3(bounds[i]), end: r3(bounds[i + 1]) }));
}

/**
 * 解析 ffmpeg silencedetect 的 stderr：逐行配对 silence_start / silence_end。
 * 2026-12-22 B3：原来用一条正则跨行配对，末尾「一直静音到文件结束」只有 silence_start 没有 silence_end 会丢掉，
 * 导致收口时间算成整段时长（字幕尾巴拖进静音）；现在用日志里的 Duration 把末尾静音补全为 [start, 文件时长]。
 */
export function parseSilenceLog(log, { end = null } = {}) {
  const out = [];
  let open = null;
  for (const line of String(log || '').split(/\r?\n/)) {
    const a = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (a) { open = Math.max(0, Number(a[1])); continue; }
    const b = line.match(/silence_end:\s*(-?[\d.]+)/);
    if (b && open != null) { const e = Number(b[1]); if (e > open) out.push([open, e]); open = null; }
  }
  if (open != null && Number.isFinite(end) && end > open) out.push([open, end]);
  return out;
}

// 2026-12-22 B3：停顿检测结果缓存（按 路径+mtime+大小+阈值）。同一段音频在重试 / 多段共用时不再重复解码。
const pauseCache = new Map();
const PAUSE_CACHE_MAX = 200;
export function clearSpeechPausesCache() { pauseCache.clear(); }

/**
 * 一段声音里说话的停顿（-35dB、0.12 秒以上）：[[开始,结束]]，以及开口 / 收口时间。
 * 2026-12-22 B3：先下混单声道 16k 再 silencedetect（解码量小很多，结果一致到 10ms 级）；
 * 末尾静音补到文件时长；结果有界缓存。
 */
export async function speechPauses(file, { noise = -35, minDur = 0.12 } = {}) {
  if (!file) return [];
  let key = `${file}|${noise}|${minDur}`;
  try { const st = statSync(file); key += `|${st.mtimeMs}|${st.size}`; } catch (_) { return []; }
  const hit = pauseCache.get(key);
  if (hit) return hit;
  const job = (async () => {
    let log = '';
    try { await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '16000', '-af', `silencedetect=noise=${noise}dB:d=${minDur}`, '-f', 'null', '-'], { onStderr: (s) => { log += s; } }); } catch (_) {}
    let dur = null;
    const dm = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (dm) dur = Number(dm[1]) * 3600 + Number(dm[2]) * 60 + Number(dm[3]);
    return parseSilenceLog(log, { end: dur });
  })();
  pauseCache.set(key, job);
  while (pauseCache.size > PAUSE_CACHE_MAX) pauseCache.delete(pauseCache.keys().next().value);
  job.catch(() => { if (pauseCache.get(key) === job) pauseCache.delete(key); });
  return job;
}

/** 原片时间 → 新片时间：按段线性映射（新片每段比原片长 / 短） */
export function mapTime(t, segMap) {
  const s = segMap.find((x) => t >= x.from - 1e-6 && t < x.to) || segMap[segMap.length - 1];
  if (!s) return t;
  const k = (s.newDur || 0) / Math.max(0.01, s.to - s.from);
  return r3(s.newStart + Math.max(0, t - s.from) * k);
}

/**
 * 字幕花字计划（成片烧字 + 剪映工程共用）：
 *   segs: [{ from, to（原片时间）, newStart, newDur（成片时间）, plan（speechSegPlan 的结果：subs / others）, audio（这一段的声音文件）}]
 *   tracks: 看原视频记下的原片字和贴纸；locate(t) → 新片 t 秒画面里产品的框（箭头用；可不给）
 */
export async function buildTextPlan({ width, height, duration, segs = [], tracks = [], locate = null, productName = '', iconFile = null }) {
  const items = [];
  const subTracks = tracks.filter((k) => k.kind === '字幕');
  const subH = subTracks.length ? subTracks.map((k) => k.box[3] - k.box[1]).sort((a, b) => a - b)[Math.floor(subTracks.length / 2)] : 0.04;
  const subY = subTracks.length ? subTracks.map((k) => center(k.box)[1]).sort((a, b) => a - b)[Math.floor(subTracks.length / 2)] : 0.8;
  const subColor = colorOf(subTracks.find((k) => k.color)?.color, '#FFFFFF');
  const subStroke = colorOf(subTracks.find((k) => k.stroke)?.stroke, '#000000');
  const segMap = segs.map((s) => ({ from: s.from, to: s.to, newStart: s.newStart, newDur: s.newDur }));
  // 字幕：每段按自己说话的停顿分时间。
  // 2026-12-22 B3：各段停顿检测先并行发起（原来逐段串行等 ffmpeg 解码），speechPauses 内部按文件缓存。
  const needPauses = segs.map((s) => (s.audio && (s.plan?.subs || []).some((x) => String(x.text || '').trim()) ? speechPauses(s.audio) : Promise.resolve([])));
  const allPauses = await Promise.all(needPauses);
  for (const [si, s] of segs.entries()) {
    const subs = (s.plan?.subs || []).filter((x) => String(x.text || '').trim());
    if (!subs.length) continue;
    const pauses = allPauses[si] || [];
    const lead = pauses.length && pauses[0][0] < 0.05 ? pauses[0][1] : 0;
    const tail = pauses.filter((x) => x[1] >= s.newDur - 0.05)[0];
    const speakEnd = tail ? tail[0] : s.newDur;
    const timed = timeChunks(subs.map((x) => ({ text: x.text, hl: x.highlight || '' })), { start: lead, end: Math.min(s.newDur, speakEnd + 0.4), pauses });
    const hlColor = colorOf(s.plan?.highlightStyle, '#FFDC00');
    for (const c of timed) items.push({ type: 'subtitle', text: c.text, hl: c.hl && c.text.includes(c.hl) ? c.hl : '', hlColor, hlScale: 1.2, start: r3(s.newStart + c.start), end: r3(s.newStart + c.end), cx: 0.5, cy: r3(subY), size: r3(Math.max(0.022, subH * 0.78)), color: subColor, stroke: subStroke, strokeW: 0.12, font: '思源黑体 Bold' });
  }
  // 标题 / 花字 / 标签：内容按每段规划（保留 / 换成新字），位置样式照原片那一处
  for (const s of segs) {
    for (const o of (s.plan?.others || []).filter((x) => x.action !== 'delete' && String(x.text || '').trim())) {
      const t0 = s.from + Number(o.from || 0), t1 = s.from + Number(o.to || (s.to - s.from));
      const label = /标签/.test(o.kind);
      const cand = tracks.filter((k) => (label ? k.kind === '标签' : /标题|花字/.test(k.kind)) && k.end > t0 - 0.5 && k.start < t1 + 0.5);
      const tr = cand.sort((a, b) => (similar(b.text, o.orig) ? 1 : 0) - (similar(a.text, o.orig) ? 1 : 0) || (b.end - b.start) - (a.end - a.start))[0];
      if (!tr) continue;
      const [cx, cy] = center(tr.box);
      const h = tr.box[3] - tr.box[1];
      const item = { type: label ? 'label' : /标题/.test(tr.kind) ? 'title' : 'huazi', text: label ? (productName || o.text) : o.text, start: mapTime(Math.max(tr.start, t0), segMap), end: mapTime(Math.min(tr.end, t1), segMap), cx: r3(label ? (tr.box[0] + tr.box[2]) / 2 + 0.02 : cx), cy: r3(cy), size: r3(Math.max(0.018, h * (label ? 0.5 : 0.75))), color: colorOf(tr.color, label ? '#FFE15A' : '#FFFFFF'), stroke: colorOf(tr.stroke, '#000000'), strokeW: 0.1, rot: 0, font: '思源黑体 Bold', anim: label ? '' : 'pop' };
      if (item.end - item.start < 0.3) item.end = r3(item.start + 0.8);
      if (label && iconFile) {
        const icon = tracks.find((k) => k.kind === '图标' && k.end > tr.start && k.start < tr.end && Math.abs(center(k.box)[1] - cy) < 0.05);
        if (icon) item.icon = { file: iconFile, cx: r3(center(icon.box)[0]), cy: r3(center(icon.box)[1]), w: r3(Math.max(0.035, icon.box[2] - icon.box[0])) };
      }
      items.push(item);
    }
  }
  // 箭头：时间照原片，位置对准新片里的产品（找不到就照原片位置）
  for (const k of tracks.filter((x) => x.kind === '箭头')) {
    const start = mapTime(k.start, segMap), end = mapTime(k.end, segMap);
    let [cx, cy] = center(k.box);
    const w = Math.max(0.1, Math.min(0.2, k.box[2] - k.box[0]));
    if (locate) {
      try {
        const b = await locate((start + end) / 2);
        if (b && b[2] > b[0] && b[3] > b[1]) { const tipX = b[0] + (b[2] - b[0]) * 0.75, tipY = b[1]; cx = Math.min(0.92, tipX + w * 0.35); cy = Math.max(0.08, tipY - w * 0.35 * (width / height) * 1.6); }
      } catch (_) {}
    }
    items.push({ type: 'arrow', start, end, cx: r3(cx), cy: r3(cy), w: r3(w) });
  }
  // 彩带：原片有就照原片的时间加
  for (const k of tracks.filter((x) => x.kind === '彩带')) items.push({ type: 'effect', name: '彩带', start: mapTime(k.start, segMap), end: mapTime(Math.max(k.end, k.start + 1.2), segMap) });
  return { v: 1, width, height, duration: r3(duration), items: items.filter((x) => x.end > x.start && x.start < duration).map((x) => ({ ...x, end: r3(Math.min(duration, x.end)) })) };
}

// —— 4. 烧进无字版 ——

const assColor = (hex) => { const h = String(hex || '#FFFFFF').replace('#', ''); return `&H00${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}&`; };
const assTime = (t) => { const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60; return `${h}:${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`; };
const escAss = (s) => String(s || '').replace(/[{}\\]/g, '');
/** 计划 → ASS 字幕文件（字体用思源黑体 Bold = Noto Sans CJK SC Bold；花字弹出动画） */
export function planToAss(plan, { font = 'Noto Sans CJK SC' } = {}) {
  const W = plan.width, H = plan.height;
  const ev = [];
  for (const x of plan.items || []) {
    if (!['title', 'subtitle', 'label', 'huazi'].includes(x.type)) continue;
    const fs = Math.max(12, Math.round((x.size * H) / 0.8));
    const bord = Math.max(1, Math.round(fs * (x.strokeW || 0.1)));
    let txt = escAss(x.text);
    if (x.hl) txt = txt.replace(escAss(x.hl), `{\\c${assColor(x.hlColor)}\\fs${Math.round(fs * (x.hlScale || 1.2))}}${escAss(x.hl)}{\\c${assColor(x.color)}\\fs${fs}}`);
    const pop = x.anim === 'pop' ? '\\fscx40\\fscy40\\t(0,180,\\fscx112\\fscy112)\\t(180,260,\\fscx100\\fscy100)' : '';
    const tags = `{\\an5\\pos(${Math.round(x.cx * W)},${Math.round(x.cy * H)})\\fn${font}\\fs${fs}\\b1\\c${assColor(x.color)}\\3c${assColor(x.stroke || '#000000')}\\bord${bord}\\shad0${x.rot ? `\\frz${-x.rot}` : ''}${pop}}`;
    ev.push(`Dialogue: 0,${assTime(x.start)},${assTime(x.end)},Default,,0,0,0,,${tags}${txt}`);
  }
  return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 2\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Default,${font},40,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,1,0,0,0,100,100,0,0,1,3,0,5,10,10,10,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${ev.join('\n')}\n`;
}

/**
 * 按计划把字和图片层烧进视频（视频不带声音也行，声音照原样复制）：
 *   assets：{ arrow: 箭头 PNG, confetti: 彩带透明视频（可不给） }
 */
export async function burnPlan({ video, plan, out, dir, fontsDir = null, assets = {} }) {
  const W = plan.width, H = plan.height;
  const ass = join(dir, 'plan.ass');
  writeFileSync(ass, planToAss(plan));
  const layers = [];
  for (const x of plan.items || []) {
    if (x.type === 'arrow' && assets.arrow && existsSync(assets.arrow)) layers.push({ file: assets.arrow, start: x.start, end: x.end, cx: x.cx, cy: x.cy, w: x.w, still: true });
    if (x.type === 'label' && x.icon?.file && existsSync(x.icon.file)) layers.push({ file: x.icon.file, start: x.start, end: x.end, cx: x.icon.cx, cy: x.icon.cy, w: x.icon.w, still: true });
    if (x.type === 'effect' && x.name === '彩带' && assets.confetti && existsSync(assets.confetti)) layers.push({ file: assets.confetti, start: x.start, end: x.end, cx: 0.5, cy: 0.5, w: 1, still: false });
  }
  const args = ['-i', video];
  for (const m of layers) {
    if (m.still) args.push('-loop', '1', '-i', m.file);
    else args.push('-itsoffset', m.start.toFixed(3), '-i', m.file);
  }
  let chain = '[0:v]null[v0]';
  layers.forEach((m, i) => {
    const pw = Math.max(2, Math.round((m.w * W) / 2) * 2);
    chain += `;[${i + 1}:v]scale=${pw}:-1,format=rgba[m${i}];[v${i}][m${i}]overlay=x=${Math.round(m.cx * W - pw / 2)}:y=${Math.round(m.cy * H)}-h/2:enable='between(t,${m.start.toFixed(2)},${m.end.toFixed(2)})'${m.still ? ':shortest=1' : ':eof_action=pass'}[v${i + 1}]`;
  });
  // 路径转义和 muxFinal 一致（Windows 盘符的冒号要转两层，见 escapeFilterPath）
  chain += `;[v${layers.length}]ass=${escapeFilterPath(ass)}${fontsDir ? `:fontsdir=${escapeFilterPath(fontsDir)}` : ''}[vo]`;
  args.push('-filter_complex', chain, '-map', '[vo]', '-map', '0:a?', '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-t', String(plan.duration), out);
  await ffmpeg(args);
  return out;
}
