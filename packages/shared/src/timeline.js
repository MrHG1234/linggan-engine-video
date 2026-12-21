// 口播长度适配（2026-12-17，整条时间线）：口播稿按句连续排、原速配音；
//   过长 → 原片全长照常替换 + 片尾从最后一段尾帧续拍；过短 → 按句截取原片前段；差不多 → 原样。
// 这里只放纯函数（好测），服务端在 pipeline/timeline.js 里用。

export const TIMING = {
  copyExtendMax: 10, // 最后一段最多比原片多生成几秒（说完原片结尾前开口的那句）；再多的才片尾续拍（D99）
  cps: 5,          // 估算语速：5 字/秒（只用来做计划；真实时长以配音为准）
  gap: 0.25,       // 句间停顿（秒）
  tail: 1,         // 说完后留的收尾（秒）
  keepTol: 0.5,    // 和原片相差这么多以内：原样
  cutLate: 2,      // 截点最多比需要的晚这么多（秒），再晚就改用镜头切换处
  shotSnap: 0.8,   // 找镜头切换处的范围（± 秒）
  cutMargin: 1,    // 看原视频时按估算截短，多留 1 秒余量（真实配音可能比估算慢）
  chunkMax: 5,     // 片尾续拍单次最多几秒
  chunkMin: 2,     // 引擎最短生成几秒
  tailWarnSec: 30, // 片尾续拍超过这个：提醒
  tailMaxSec: 60,  // 片尾续拍超过这个：不做
  speechOver: 4,   // 人物开口说的作品（D95）：截下来的原片最多比估算短这么多，多出来的由最后一段多生成，不续拍
};

const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
/** 算字数：汉字、字母、数字都算一个，标点和空白不算 */
export const speechChars = (s) => String(s || '').replace(/[\s，。！？、；：,.!?;:“”"'‘’（）()《》【】\-—…·]/g, '').length;

/**
 * 客户自己的口播稿拆成句：按 。！？!?；; 和换行拆，过长的句子（> max 字）再按逗号拆。只拆不改字。
 * @returns {string[]}
 */
export function splitScript(text, { max = 40 } = {}) {
  const parts = String(text || '').replace(/\r/g, '').split(/(?<=[。！？!?；;])|\n+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (p.length <= max) { out.push(p); continue; }
    let cur = '';
    for (const seg of p.split(/(?<=[，,、：:])/)) {
      if (cur && (cur + seg).length > max) { out.push(cur); cur = seg; } else cur += seg;
    }
    if (cur) out.push(cur);
  }
  return out;
}

/** 估一句 / 一篇的配音时长（秒） */
export const estimateSec = (texts, { cps = TIMING.cps, gap = TIMING.gap } = {}) => {
  const list = (Array.isArray(texts) ? texts : [texts]).filter((t) => speechChars(t) > 0);
  return r3(list.reduce((a, t) => a + speechChars(t) / cps, 0) + Math.max(0, list.length - 1) * gap);
};

/**
 * 原速排句：一句接一句，句间停顿 gap；AI 改写的句子（有 origStart）不早于原片那句开口的时间（保留原片节奏），
 * 客户自己的稿子（没有 origStart）直接接着排。**不加速**：说不完就往后顺延，多出来的交给片尾续拍。
 * @param {{index:number, dur:number, origStart?:number|null}[]} items 按顺序、只含有字的句子
 * @returns {{ lines: {index:number,start:number,end:number}[], speechEnd: number }}
 */
export function placeLines(items, { s0 = 0, gap = TIMING.gap } = {}) {
  let cursor = Math.max(0, Number(s0) || 0);
  const lines = [];
  items.forEach((it, i) => {
    const o = Number(it.origStart);
    const start = r3(Number.isFinite(o) && it.origStart != null ? Math.max(o, i ? cursor : o) : cursor);
    const end = r3(start + Math.max(0, Number(it.dur) || 0));
    lines.push({ index: it.index, start, end });
    cursor = end + gap;
  });
  return { lines, speechEnd: lines.length ? lines[lines.length - 1].end : 0 };
}

/**
 * 过短时截在哪（句级）：原片里结束时间 ≥ need 的第一句的结束处；
 * 这句结束得太晚（> need + cutLate）就取 need 附近 ±shotSnap 的镜头切换处，都没有就取 need。
 */
export function cutPoint({ need, total, sentences = [], shots = [] }, { cutLate = TIMING.cutLate, shotSnap = TIMING.shotSnap } = {}) {
  const D = Number(total) || 0;
  const n = Math.min(D, Math.max(0, Number(need) || 0));
  const s = (sentences || []).map((x) => Number(x.end)).filter((e) => Number.isFinite(e) && e >= n - 1e-6).sort((a, b) => a - b)[0];
  if (s != null && s <= n + cutLate) return r3(Math.min(D, s));
  const cuts = (shots || []).map((x) => Number(x.end)).filter((e) => Number.isFinite(e) && e > 0 && e < D && Math.abs(e - n) <= shotSnap && e >= n - 0.2);
  if (cuts.length) return r3(cuts.sort((a, b) => Math.abs(a - n) - Math.abs(b - n))[0]);
  return r3(n);
}

/**
 * 人物开口说的作品截短（D95）：截在句子之间的停顿上（不截在半句中间，参考视频里不能带着下一句的开头）。
 * 取离估算时长最近的停顿；截得比估算短的按 1.5 倍算差距（宁可多截一句也别太短），最多短 speechOver 秒。
 * 12-19 瑶姐lucky：新口播 31 字按 5 字/秒估 6.2 秒，原片第一句 37 字只说了 4.14 秒 → 截在 4.19（第一句说完）。
 * 没有合适的返回 null（照旧按 cutPoint）。
 */
export function speechCutPoint(sentences = [], need, { over = TIMING.speechOver, total } = {}) {
  const s = (sentences || []).filter((x) => String(x?.text || '').trim());
  const D = Number(total) || Infinity;
  const n = Number(need);
  let best = null;
  for (let i = 0; i < s.length - 1; i++) {
    const g = r3((Number(s[i].end) + Number(s[i + 1].start)) / 2);
    if (g >= D - TIMING.keepTol || n - g > over) continue;
    const score = g >= n ? g - n : (n - g) * 1.5;
    if (!best || score <= best.score) best = { g, score };
  }
  return best ? best.g : null;
}

/**
 * 整条时间线的计划。
 * @param {{ total:number, speechEnd:number, sentences?:object[], shots?:object[], allowCut?:boolean, tail?:number, margin?:number }} x
 *   speechEnd = 口播说完的时间（估算或真实）；allowCut = 能不能截短（客户自己的稿子才截，AI 改写的保留原片结尾）
 * @returns {{ mode:'keep'|'cut'|'extend', need:number, total:number, cutAt:number|null, extendSec:number }}
 */
export function planTimeline({ total, speechEnd, sentences = [], shots = [], allowCut = true, tail = TIMING.tail, margin = 0 }, opts = {}) {
  const D = Number(total) || 0;
  const need = r3((Number(speechEnd) || 0) + tail);
  const tol = opts.keepTol ?? TIMING.keepTol;
  if (need > D + tol) return { mode: 'extend', need, total: D, cutAt: null, extendSec: r3(need - D) };
  if (allowCut && need < D - tol) {
    const c = cutPoint({ need: need + margin, total: D, sentences, shots }, opts);
    if (c < D - tol) return { mode: 'cut', need, total: D, cutAt: c, extendSec: 0 };
  }
  return { mode: 'keep', need, total: D, cutAt: null, extendSec: 0 };
}

/**
 * 片尾续拍分几截：每截 ≤ chunkMax 秒，生成时长取整、不少于 chunkMin（多出来的合成时剪掉）。
 * @returns {{ gen:number, keep:number }[]}  gen = 提交给引擎的秒数（整数），keep = 实际用几秒
 */
export function tailChunks(sec, { chunkMax = TIMING.chunkMax, chunkMin = TIMING.chunkMin } = {}) {
  const s = Math.max(0, Number(sec) || 0);
  if (s < 0.05) return [];
  const n = Math.max(1, Math.ceil(s / chunkMax - 1e-9));
  const each = s / n;
  return Array.from({ length: n }, () => ({ gen: Math.max(chunkMin, Math.ceil(each - 1e-9)), keep: r3(each) }));
}
