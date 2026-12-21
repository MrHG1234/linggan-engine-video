// 口播类视频的句子时间与切段（2026-12-19，D95）
//   - ASR 给的句子边界常常不准：12-19 瑶姐lucky 第一句 ASR 说 0~5.39 秒，实际 4.2 秒就说完了（4.20~4.25 秒有停顿、
//     4.6 秒字幕已经换成下一句）。按 ASR 切段，参考视频里就带上了下一句的开头，模型照着把原话说出来。
//   - 做法：在 ASR 边界附近找声音里最深的停顿，把句子边界挪到停顿上；口播作品的分段边界再吸附到句子之间的停顿。

/** 句子之间的停顿：在 ASR 边界前后找最安静的那一小段（env：每 step 秒一个 dB 值） */
export function calibrateSentences(sentences = [], env = [], { step = 0.05, before = 1.6, after = 0.6, minDb = -32 } = {}) {
  const out = (sentences || []).map((s) => ({ ...s }));
  if (out.length < 2 || !env.length) return out;
  const at = (t) => env[Math.max(0, Math.min(env.length - 1, Math.round(t / step)))];
  for (let i = 0; i < out.length - 1; i++) {
    const a = out[i], b = out[i + 1];
    const asr = (Number(a.end) + Number(b.start)) / 2;
    // 只在这两句自己的范围里找（各留 0.3 秒，不把一句话挤没）
    const lo = Math.max(Number(a.start) + 0.3, asr - before);
    const hi = Math.min(Number(b.end) - 0.3, asr + after);
    if (!(hi > lo)) continue;
    let best = null;
    for (let t = lo; t <= hi + 1e-9; t += step) {
      const v = at(t);
      if (best == null || v < best.v) best = { t, v };
    }
    // 不够安静（找不到真正的停顿）就保留 ASR 的边界
    if (!best || best.v > minDb) continue;
    // 停顿的范围：从最安静的点往两边扩到 -32dB 以上为止
    let s0 = best.t, s1 = best.t;
    while (s0 - step >= lo && at(s0 - step) <= minDb) s0 -= step;
    while (s1 + step <= hi && at(s1 + step) <= minDb) s1 += step;
    const end = r3(s0), start = r3(Math.max(s0, s1));
    if (Math.abs(end - Number(a.end)) < 0.05 && Math.abs(start - Number(b.start)) < 0.05) continue;
    a.asrEnd = a.asrEnd ?? a.end; b.asrStart = b.asrStart ?? b.start;
    a.end = end; b.start = start;
    a.calibrated = true; b.calibrated = true;
  }
  // 字级时间按新的句子范围等比缩放（ASR 的字时间本身也是从句子范围摊出来的）
  for (const s of out) {
    if (!s.calibrated || !Array.isArray(s.words) || !s.words.length) continue;
    const o0 = Number(s.asrStart ?? s.start), o1 = Number(s.asrEnd ?? s.end);
    const span = o1 - o0;
    if (!(span > 0)) continue;
    const k = (Number(s.end) - Number(s.start)) / span;
    s.words = s.words.map((w) => ({ ...w, s: r3(Number(s.start) + (Number(w.s) - o0) * k), e: r3(Number(s.start) + (Number(w.e) - o0) * k) }));
  }
  return out;
}

/** 句子之间可以下刀的位置（前一句说完和后一句开口的中点） */
export function sentenceGaps(sentences = []) {
  const s = (sentences || []).filter((x) => String(x?.text || '').trim());
  const gaps = [];
  for (let i = 0; i < s.length - 1; i++) gaps.push(r3((Number(s[i].end) + Number(s[i + 1].start)) / 2));
  return gaps;
}

/**
 * 口播作品：分段边界吸附到句子之间（不在一句话中间切）。
 * 每个中间边界挪到最近的句间停顿；挪完太短（< minSec，万相最短生成 2 秒）或撞到一起的边界去掉（两段合并）。
 */
export function snapSegmentsToSentences(plan = [], sentences = [], { minSec = 2, total } = {}) {
  if (!Array.isArray(plan) || plan.length < 2) return plan;
  const gaps = sentenceGaps(sentences);
  if (!gaps.length) return plan;
  const end = Number(total ?? plan.at(-1).end);
  const segs = plan.map((x) => ({ ...x }));
  const bounds = [0];
  for (let i = 0; i < segs.length - 1; i++) {
    const t = Number(segs[i].end);
    const g = gaps.reduce((b, x) => (Math.abs(x - t) < Math.abs(b - t) ? x : b), gaps[0]);
    bounds.push(g);
  }
  bounds.push(end);
  // 合并：边界不递增或某段太短，就把这条边界去掉（这一段和下一段并成一段，段落名用前一段的）
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const s = bounds[i], e = bounds[i + 1];
    const cur = { ...segs[i], start: r3(s), end: r3(e) };
    const prev = out.at(-1);
    if (prev && (cur.start <= prev.start + minSec - 1e-6 || prev.end - prev.start < minSec)) {
      prev.end = cur.end;
      prev.shotIndexes = [...new Set([...(prev.shotIndexes || []), ...(cur.shotIndexes || [])])];
      if (cur.part && prev.part && !String(prev.part).includes(cur.part)) prev.part = `${prev.part} + ${cur.part}`;
      continue;
    }
    if (prev) prev.end = cur.start;
    out.push(cur);
  }
  // 最后一段太短：并进前一段
  if (out.length > 1 && out.at(-1).end - out.at(-1).start < minSec) { const z = out.pop(); out.at(-1).end = z.end; }
  for (const x of out) x.duration = r3(x.end - x.start);
  return out;
}

/**
 * 口播作品合并成大段（D97，2026-12-19 珠宝口播实测：一段一次生成最顺，接缝越少越好）：
 * 相邻两段加起来不超过 maxSec 就并成一段；边界已经吸附在句子之间，合并后照旧落在句间。单段本身超过 maxSec 的不拆。
 */
export function mergeSpeechChunks(plan = [], { maxSec = 20 } = {}) {
  if (!Array.isArray(plan) || plan.length < 2 || !(maxSec > 0)) return plan;
  const out = [];
  for (const x of plan) {
    const prev = out.at(-1);
    if (prev && Number(x.end) - Number(prev.start) <= maxSec + 1e-6) {
      prev.end = x.end;
      prev.shotIndexes = [...new Set([...(prev.shotIndexes || []), ...(x.shotIndexes || [])])];
      if (x.part && prev.part && !String(prev.part).includes(x.part)) prev.part = `${prev.part} + ${x.part}`;
      if (x.purpose && prev.purpose && !String(prev.purpose).includes(x.purpose)) prev.purpose = `${prev.purpose} + ${x.purpose}`;
      prev.duration = r3(Number(prev.end) - Number(prev.start));
      continue;
    }
    out.push({ ...x, duration: r3(Number(x.end) - Number(x.start)) });
  }
  return out;
}

/**
 * 太长的段在句子之间拆开（D98，12-20 实测：一次生成 26~32 秒口播明显变乱，20 秒以内稳）：
 * 超过 maxSec 的段，在段内的句间停顿里挑最接近等分点的位置切开，每块不短于 minSec；段内没有句间停顿的不拆。
 */
export function splitLongChunks(plan = [], sentences = [], { maxSec = 15, minSec = 4 } = {}) {
  if (!Array.isArray(plan) || !(maxSec > 0)) return plan;
  const gaps = sentenceGaps(sentences);
  const out = [];
  for (const x of plan) {
    const start = Number(x.start), end = Number(x.end);
    if (end - start <= maxSec + 1e-6) { out.push(x); continue; }
    const inner = gaps.filter((g) => g > start + minSec - 1e-6 && g < end - minSec + 1e-6);
    const n = Math.ceil((end - start) / maxSec);
    const cuts = [];
    let from = start;
    for (let k = 1; k < n; k++) {
      const ideal = start + ((end - start) * k) / n;
      const g = inner.filter((v) => v > from + minSec - 1e-6).sort((a, b) => Math.abs(a - ideal) - Math.abs(b - ideal))[0];
      if (g == null) break;
      cuts.push(g); from = g;
    }
    const bounds = [start, ...cuts, end];
    for (let i = 0; i < bounds.length - 1; i++) out.push({ ...x, start: r3(bounds[i]), end: r3(bounds[i + 1]), duration: r3(bounds[i + 1] - bounds[i]) });
  }
  return out;
}

/** 去掉标点和空白（比对口播 / 字幕内容用） */
export const bareText = (s) => String(s || '').replace(/[\s，。！？、；：,.!?;:"“”'‘’（）()《》【】「」…—\-~～]/g, '');

/**
 * 新口播拆成 n 条字幕（模型给的拆法对不上原文时的兜底）：先按标点切，再按字数合并 / 再切，凑够 n 条。
 * 返回 [{ text, highlight:'' }]，拼起来（去标点）和原文一字不差。
 */
export function splitSubtitles(text, n) {
  const want = Math.max(1, Math.round(n) || 1);
  let parts = String(text || '').split(/(?<=[，。！？、；,.!?;])/).map((x) => x.replace(/[，。！？、；,.!?;]+$/, '').trim()).filter(Boolean);
  if (!parts.length) return [];
  while (parts.length > want) {
    // 合并相邻两条里加起来最短的
    let k = 0, best = Infinity;
    for (let i = 0; i < parts.length - 1; i++) { const l = parts[i].length + parts[i + 1].length; if (l < best) { best = l; k = i; } }
    parts.splice(k, 2, parts[k] + parts[k + 1]);
  }
  while (parts.length < want) {
    // 把最长的一条从中间切开（至少 4 个字才切）
    let k = 0; for (let i = 1; i < parts.length; i++) if (parts[i].length > parts[k].length) k = i;
    const s = parts[k];
    if (s.length < 4) break;
    const m = Math.ceil(s.length / 2);
    parts.splice(k, 1, s.slice(0, m), s.slice(m));
  }
  return parts.map((t) => ({ text: t, highlight: '' }));
}

const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
