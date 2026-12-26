// 口播类视频的句子时间与切段（2026-12-19，D95）
//   - ASR 给的句子边界常常不准：12-19 瑶姐lucky 第一句 ASR 说 0~5.39 秒，实际 4.2 秒就说完了（4.20~4.25 秒有停顿、
//     4.6 秒字幕已经换成下一句）。按 ASR 切段，参考视频里就带上了下一句的开头，模型照着把原话说出来。
//   - 做法：在 ASR 边界附近找声音里最深的停顿，把句子边界挪到停顿上；口播作品的分段边界再吸附到句子之间的停顿。

// 2026-12-22 B6：长空白检测（音频包络里的安静区间 / ASR 句子里的长静音）
//   有些 ASR 句子把两句话并成一句（中间停了一秒多还在同一句里），或者时间跨过一大段静音：
//   calibrateSentences 原来只修句子之间的边界，句子内部的长空白不管，切段 / 吸附边界时就没有可用的停顿点。
//   这里从包络里找出连续安静区间（<= minDb），句子内部的达到 minSilence 的长静音把句子拆成多片（边界落在静音两端）。

/** 从包络里找安静区间：[{ start, end }]（秒，绝对时间；end 是最后一个安静采样点的时刻）。连续 <= minDb 的样本，长度 >= minDur 秒才算 */
export function silenceRuns(env = [], { step = 0.05, minDb = -32, minDur = 0.12 } = {}) {
  const runs = [];
  if (!Array.isArray(env) || !env.length || !(step > 0)) return runs;
  let i0 = -1;
  for (let i = 0; i <= env.length; i++) {
    const quiet = i < env.length && Number(env[i]) <= minDb;
    if (quiet) { if (i0 < 0) i0 = i; continue; }
    if (i0 >= 0) {
      const dur = (i - i0) * step;
      if (dur + 1e-9 >= minDur) runs.push({ start: r3(i0 * step), end: r3((i - 1) * step) });
      i0 = -1;
    }
  }
  return runs;
}

/**
 * 把跨了长静音的 ASR 句子拆开（2026-12-22 B6）。
 *   - 只拆句子内部的安静区间（两端各留 minPart 秒，不把句首 / 句尾挤没），长度 >= minSilence；
 *   - 前一片结束 = 静音开始，后一片开始 = 静音结束（句间停顿的中点就是静音正中，切段会落在静音里）；
 *   - 有字级时间（words）就按字的中点归片、文本也用字拼回去；没有就按各片时长占比切文本（拼回去和原文一样）。
 *   - 没拆分时原样返回那份句子对象（不额外复制）。
 */
export function splitSentencesAtSilence(sentences = [], env = [], { step = 0.05, minDb = -32, minSilence = 0.8, minPart = 0.35 } = {}) {
  const runs = minSilence > 0 && Array.isArray(env) && env.length ? silenceRuns(env, { step, minDb, minDur: minSilence }) : [];
  const out = [];
  for (const s of sentences || []) {
    const start = Number(s.start), end = Number(s.end);
    const inner = end > start ? runs.filter((q) => q.start >= start + minPart - 1e-9 && q.end <= end - minPart + 1e-9) : [];
    if (!inner.length) { out.push(s); continue; }
    const bounds = [{ start, end: inner[0].start }];
    for (let i = 0; i < inner.length; i++) bounds.push({ start: inner[i].end, end: i + 1 < inner.length ? inner[i + 1].start : end });
    const words = Array.isArray(s.words) ? s.words : [];
    if (!words.length && ![...String(s.text || '')].length) { out.push(s); continue; }
    const pieces = [];
    if (words.length) {
      const groups = bounds.map(() => []);
      for (const w of words) {
        const mid = (Number(w.s) + Number(w.e)) / 2;
        let k = 0;
        for (let j = 0; j < bounds.length; j++) if (mid >= bounds[j].start - 1e-9) k = j;
        groups[k].push(w);
      }
      for (let k = 0; k < bounds.length; k++) {
        if (!groups[k].length) continue;
        const text = groups[k].map((w) => String(w.w ?? '')).join('').trim();
        pieces.push({ ...s, start: r3(bounds[k].start), end: r3(bounds[k].end), text: text || String(s.text || '').trim(), words: groups[k] });
      }
    } else {
      const chars = [...String(s.text || '')];
      const spans = bounds.map((b) => Math.max(0.01, b.end - b.start));
      const sum = spans.reduce((a, b) => a + b, 0) || 1;
      let at = 0;
      for (let k = 0; k < bounds.length; k++) {
        const rest = bounds.length - 1 - k;
        let n = k === bounds.length - 1 ? chars.length - at : Math.round((chars.length * spans[k]) / sum);
        n = Math.max(rest === 0 ? 0 : 1, Math.min(n, chars.length - at - rest));
        const text = chars.slice(at, at + n).join('').trim();
        at += n;
        if (!text) continue;
        pieces.push({ ...s, start: r3(bounds[k].start), end: r3(bounds[k].end), text });
      }
    }
    if (pieces.length > 1) out.push(...pieces); else out.push(s);
  }
  return out;
}

/**
 * 用画面上的字幕改正语音转写听错的字（D107）：国风旁白「度己一生」被听成「妒极一生」，改写和查重都会跟着错。
 * 很保守：这句话时间里的字幕连起来和转写字数一样、六成以上的字相同才改（同音错字正是这种情况），只换字、标点照旧。
 * said：[{ t, text }]（逐条字幕原文，按时间）。返回 { sentences, fixed }。
 */
export function fixByCaptions(sentences = [], said = [], { pad = 1 } = {}) {
  const bare = (t) => [...String(t || '').replace(/[\s，。！？、；：,.!?;:"“”'‘’（）()《》【】「」…—\-~～]/g, '')];
  let fixed = 0;
  const same = (a, b) => a.length === b.length && a.filter((x, i) => x === b[i]).length;
  const out = (sentences || []).map((s) => {
    const src = bare(s.text);
    if (src.length < 2) return s;
    // 同一条字幕隔半秒又读了一遍、有一两个字读得不一样：几种读法都留着试
    const near = said.filter((x) => x.t >= Number(s.start) - pad && x.t <= Number(s.end) + pad).map((x) => bare(x.text)).filter((x) => x.length);
    let pos = 0; const dst = [...src]; let hit = 0;
    for (const cap of near) {
      // 在这句话里找和这条字幕最像的一截（从上一条的位置往后）
      let best = null;
      for (let k = Math.max(0, pos - cap.length); k + cap.length <= src.length; k++) { const n = same(cap, src.slice(k, k + cap.length)); if (n && (!best || n > best.n)) best = { k, n }; }
      if (!best || best.n / cap.length < 0.5 || best.n === cap.length) { if (best) pos = best.k + cap.length; continue; }
      if (cap.some((x, i) => x !== dst[best.k + i])) { cap.forEach((x, i) => { dst[best.k + i] = x; }); hit++; }
      pos = best.k + cap.length;
    }
    if (!hit) return s;
    fixed++;
    let i = 0;
    const put = (t) => [...String(t)].map((ch) => (bare(ch).length ? dst[i++] ?? ch : ch)).join('');
    const text = put(s.text);
    i = 0;
    const words = Array.isArray(s.words) ? s.words.map((w) => ({ ...w, w: put(w.w) })) : s.words;
    return { ...s, text, ...(words ? { words } : {}), asrText: s.text };
  });
  return { sentences: out, fixed };
}

/** 一句话里每个逗号大概在第几秒（按字数摊） */
function commaTimes(s) {
  const parts = String(s.text || '').split(/[，,、；;：:]/).map((x) => [...x.replace(/[。！？!?\s]/g, '')].length);
  const sum = parts.reduce((a, b) => a + b, 0);
  if (!sum) return [];
  let acc = 0;
  return parts.slice(0, -1).map((n) => { acc += n; return Number(s.start) + ((Number(s.end) - Number(s.start)) * acc) / sum; });
}

/** 句子之间的停顿：在 ASR 边界前后找最安静的那一小段（env：每 step 秒一个 dB 值） */
export function calibrateSentences(sentences = [], env = [], { step = 0.05, before = 1.6, after = 0.6, minDb = -32, splitSilence = 0.8, splitMinPart = 0.35 } = {}) {
  const out = (sentences || []).map((s) => ({ ...s }));
  if (!env.length) return out;
  if (out.length >= 2) {
    const at = (t) => env[Math.max(0, Math.min(env.length - 1, Math.round(t / step)))];
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i], b = out[i + 1];
      const asr = (Number(a.end) + Number(b.start)) / 2;
      // 只在这两句自己的范围里找（各留 0.3 秒，不把一句话挤没）
      const lo = Math.max(Number(a.start) + 0.3, asr - before);
      const hi = Math.min(Number(b.end) - 0.3, asr + after);
      if (!(hi > lo)) continue;
      // 停顿 = 连着安静（≤ minDb）的一小段；挪得远（> 0.6 秒）的要更可靠：够长，而且不是这句话中间逗号那里的停顿
      // （12-25 国风旁白「让人三尺，度己一生」念得慢，第 1 句被切在逗号上，后半句全挤到下一句里）
      const commas = commaTimes(a);
      let best = null, run = null;
      const close = () => {
        if (!run) return;
        const mid = (run.s0 + run.s1) / 2;
        const far = asr - run.s1 > 0.6;
        if (!(far && (run.s1 - run.s0 < step * 1.5 || commas.some((x) => Math.abs(x - mid) <= 0.3))) && (!best || run.v < best.v)) best = run;
        run = null;
      };
      for (let t = lo; t <= hi + 1e-9; t += step) {
        const v = at(t);
        if (v > minDb) { close(); continue; }
        if (run) { run.s1 = t; run.v = Math.min(run.v, v); } else run = { s0: t, s1: t, v };
      }
      close();
      // 不够安静（找不到真正的停顿）就保留 ASR 的边界
      if (!best) continue;
      const { s0, s1 } = best;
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
  }
  // 2026-12-22 B6：句子内部跨了长静音的拆开（splitSilence<=0 可关闭；没有长静音时结果与原来一致）
  return splitSilence > 0 ? splitSentencesAtSilence(out, env, { step, minDb, minSilence: splitSilence, minPart: splitMinPart }) : out;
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
 * hardCuts（2026-12-22）：原片的硬切点 / 换装点。边界本来就在硬切点附近（±0.6 秒，由 planSemanticSegments 对齐过）时
 * 保留在硬切点上，不再被挪到句间停顿 —— 否则换装视频里会把两套衣服并进同一段。不传 hardCuts 时行为与原来完全一致。
 */
export function snapSegmentsToSentences(plan = [], sentences = [], { minSec = 2, total, hardCuts = [] } = {}) {
  if (!Array.isArray(plan) || plan.length < 2) return plan;
  const gaps = sentenceGaps(sentences);
  if (!gaps.length) return plan;
  const end = Number(total ?? plan.at(-1).end);
  const segs = plan.map((x) => ({ ...x }));
  const cuts = (Array.isArray(hardCuts) ? hardCuts : []).map(Number).filter(Number.isFinite);
  const bounds = [0];
  for (let i = 0; i < segs.length - 1; i++) {
    const t = Number(segs[i].end);
    const nearCut = cuts.reduce((b, x) => (b == null || Math.abs(x - t) < Math.abs(b - t) ? x : b), null);
    if (nearCut != null && Math.abs(nearCut - t) <= 0.6) { bounds.push(nearCut); continue; }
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
export function splitLongChunks(plan = [], sentences = [], { maxSec = 15, minSec = 4, shotCuts = [] } = {}) {
  if (!Array.isArray(plan) || !(maxSec > 0)) return plan;
  // 换镜头的地方接缝看不出来：那里的停顿优先（当作近 2 秒）
  const cost = (g, ideal) => Math.abs(g - ideal) - (shotCuts.some((c) => Math.abs(Number(c) - g) <= 0.5) ? 2 : 0);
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
      const g = inner.filter((v) => v > from + minSec - 1e-6).sort((a, b) => cost(a, ideal) - cost(b, ideal))[0];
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

/** 一条字幕最多几个字：再长就换下一条（真正能放几个字按画面宽度和字号算，见 text-plan 的 captionCapacity） */
export const CAPTION_MAX = 14;
const wordSeg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('zh', { granularity: 'word' }) : null;
/** 一个太长的短句拆成几条：切在词和词之间，尽量均匀，优先切在「的 / 了 / 就」这类字后面 */
function cutClause(s, max) {
  const chars = [...s];
  const n = Math.ceil(chars.length / max);
  if (n <= 1) return [s];
  const stops = []; // 可以切的位置（第几个字之后）
  if (wordSeg) { let k = 0; for (const x of wordSeg.segment(s)) { k += [...x.segment].length; stops.push(k); } } else for (let k = 1; k < chars.length; k++) stops.push(k);
  const out = [];
  let from = 0;
  for (let i = n; i > 1; i--) {
    const left = chars.length - from;
    const ideal = from + left / i;
    const lo = Math.max(from + 1, chars.length - (i - 1) * max), hi = Math.min(from + max, chars.length - 1);
    const cands = stops.filter((k) => k >= lo && k <= hi);
    const score = (k) => Math.abs(k - ideal) - (/[的了着过都就也会是在]/.test(chars[k - 1]) ? 1.5 : 0) + (/[的了着过样们吗呢吧啊]/.test(chars[k] || '') ? 4 : 0);
    const at = cands.length ? cands.sort((a, b) => score(a) - score(b))[0] : Math.max(lo, Math.min(hi, Math.round(ideal)));
    out.push(chars.slice(from, at).join(''));
    from = at;
  }
  out.push(chars.slice(from).join(''));
  return out;
}
/**
 * 一段话拆成一条条短字幕（2026-12-25，D107）：按标点（就是说话的停顿）拆，一条不超过 max 个字；
 * 太长的短句在词和词之间再拆，不到 min 个字的零碎短句和旁边的并成一条（中间留个空格）。
 * 拼起来（去标点、空格）和原文一字不差。返回 ['心宽一寸', '路就宽一丈', …]
 */
export function captionLines(text, { max = CAPTION_MAX, min = 4 } = {}) {
  const lim = Math.max(4, Math.floor(max));
  const parts = String(text || '').split(/(?<=[，。！？、；：,.!?;:…\n])/).map((x) => x.replace(/^[\s，。！？、；：,.!?;:…]+|[\s，。！？、；：,.!?;:…]+$/g, '')).filter((x) => bareText(x));
  const out = [];
  for (const p of parts) out.push(...cutClause(p, lim));
  const len = (s) => [...s].length;
  for (let i = 0; i < out.length && out.length > 1;) {
    if (len(out[i]) >= min) { i++; continue; }
    // 零碎短句：优先并进后一条（「哈喽」+「我们这套手镯」），放不下就并进前一条，都放不下就单独一条
    if (i + 1 < out.length && len(out[i]) + len(out[i + 1]) + 1 <= lim) { out.splice(i, 2, `${out[i]} ${out[i + 1]}`); continue; }
    if (i > 0 && len(out[i - 1]) + len(out[i]) + 1 <= lim) { out.splice(i - 1, 2, `${out[i - 1]} ${out[i]}`); continue; }
    i++;
  }
  return out;
}

/**
 * 太长的字幕拆短：subs = [{ text, highlight, from?, to?, … }]，拼起来是口播稿 speech（可以缺开头 / 结尾几个字）。
 * 不超过 max 个字的原样留着（保持原片那种断法）；超过的回到口播稿里找到带标点的原文，再按 captionLines 拆，时间按字数分。
 */
export function refineCaptions(subs, speech, { max = CAPTION_MAX } = {}) {
  const src = [...String(speech || '')];
  const idx = []; // 去掉标点后的第 k 个字在原文里的位置
  src.forEach((c, i) => { if (bareText(c)) idx.push(i); });
  const bare = idx.map((i) => src[i]).join('');
  let at = 0;
  const out = [];
  for (const x of subs || []) {
    const b = bareText(x.text);
    const n = [...b].length;
    const k = b ? [...bare.slice(0, Math.max(0, bare.indexOf(b, [...bare].slice(0, at).join('').length)))].length : -1;
    const found = b && bare.indexOf(b, [...bare].slice(0, at).join('').length) >= 0;
    if (found) at = k + n;
    if ([...String(x.text || '')].length <= max) { out.push(x); continue; }
    const full = found ? src.slice(idx[k], idx[k + n - 1] + 1).join('') : String(x.text);
    const parts = captionLines(full, { max });
    if (parts.length < 2) { out.push(x); continue; }
    const total = parts.reduce((a, p) => a + bareText(p).length, 0) || 1;
    const t0 = Number(x.from), t1 = Number(x.to);
    let acc = 0;
    parts.forEach((p) => {
      const a = acc; acc += bareText(p).length;
      const time = Number.isFinite(t0) && Number.isFinite(t1) ? { from: r3(t0 + ((t1 - t0) * a) / total), to: r3(t0 + ((t1 - t0) * acc) / total) } : {};
      out.push({ ...x, ...time, text: p, highlight: x.highlight && p.includes(x.highlight) ? x.highlight : '' });
    });
  }
  return out;
}

/**
 * 字幕按人真正说到哪几个字来定时间：lines = 一条条字幕文字，words = 把这段声音转成文字得到的字级时间 [{ w, s, e }]。
 * 逐字对齐（多字、漏字、个别听错都能跨过去）；对上的不到六成就返回 null，由调用方退回按停顿估。
 * 返回 [{ start, end }]：和 lines 一一对应，从说到第一个字开始，到下一条开始（中间空得久就早点收）。
 */
export function alignCaptions(lines, words, { start = 0, end = Infinity, lead = 0.05, hold = 0.35, gap = 0.6 } = {}) {
  const want = [];
  (lines || []).forEach((t, i) => { for (const c of bareText(t).toLowerCase()) want.push({ c, i }); });
  const got = [];
  for (const w of words || []) {
    const cs = [...bareText(w?.w).toLowerCase()];
    const s = Number(w?.s), e = Number(w?.e);
    if (!cs.length || !Number.isFinite(s) || !Number.isFinite(e)) continue;
    cs.forEach((c, k) => got.push({ c, s: s + ((e - s) * k) / cs.length, e: s + ((e - s) * (k + 1)) / cs.length }));
  }
  const m = want.length, n = got.length;
  if (!m || !n || !lines.length) return null;
  // 最长公共子序列：want[a] ↔ got[b]
  const L = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let a = m - 1; a >= 0; a--) for (let b = n - 1; b >= 0; b--) L[a][b] = want[a].c === got[b].c ? L[a + 1][b + 1] + 1 : Math.max(L[a + 1][b], L[a][b + 1]);
  if (L[0][0] / m < 0.6) return null;
  const hit = new Array(m).fill(null);
  for (let a = 0, b = 0; a < m && b < n;) { if (want[a].c === got[b].c) { hit[a] = got[b]; a++; b++; } else if (L[a + 1][b] >= L[a][b + 1]) a++; else b++; }
  const spans = lines.map((_, i) => {
    const ks = want.map((x, k) => (x.i === i ? k : -1)).filter((k) => k >= 0);
    const on = ks.filter((k) => hit[k]);
    if (!on.length) return null;
    // 第一个字没对上：按每字 0.2 秒往前推
    return { s: hit[on[0]].s - (on[0] - ks[0]) * 0.2, e: hit[on.at(-1)].e + (ks.at(-1) - on.at(-1)) * 0.2 };
  });
  if (spans.some((x) => !x)) return null;
  const top = Number.isFinite(end) ? end : spans.at(-1).e + hold;
  const st = [];
  spans.forEach((x, i) => st.push(Math.min(top, Math.max(i ? st[i - 1] + 0.2 : start, x.s - lead))));
  return spans.map((x, i) => {
    const next = i + 1 < st.length ? st[i + 1] : top;
    const own = Math.min(next, Math.max(st[i] + 0.2, x.e + hold));
    return { start: r3(st[i]), end: r3(i + 1 < st.length && next - x.e <= gap ? next : own) };
  });
}

const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
