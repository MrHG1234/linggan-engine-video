// 把镜头合并成「生成段」：沿镜头边界切，满足视频编辑模型时长限制（参考 plan_segments.py）。
// Seedance 2.5 编辑：参考视频 4~30.2 秒（实测）；Kling 4.0：3~30 秒；HappyWan：2~45 秒。
export const SEGMENT_MAX_SEC = 5; // 补充说明 2：小样 3~5 秒一段（引擎上限 30、下限 4）
export const SEGMENT_MIN_SEC = 4;
// 语义分段：单段上限放到模型允许的 30 秒，让段落边界由内容决定而不是被时长挤出来
export const SEMANTIC_MAX_SEC = 30;
export const SEMANTIC_MIN_SEC = 4;

/**
 * @param {{index:number,start:number,end:number}[]} shots
 * @param {{max?:number,min?:number,total?:number}} opts
 * @returns {{index:number,shotIndexes:number[],start:number,end:number,duration:number}[]}
 */
export function planSegments(shots, { max = SEGMENT_MAX_SEC, min = SEGMENT_MIN_SEC, total } = {}) {
  if (!shots?.length) return [];
  // 1. 超长单镜头先硬切成 ≤max 的片（尽量均分，避免最后剩一小截）
  const units = [];
  for (const s of shots) {
    const d = s.end - s.start;
    if (d <= max) { units.push({ shots: [s.index], start: s.start, end: s.end }); continue; }
    const n = Math.ceil(d / max);
    const step = d / n;
    for (let k = 0; k < n; k++) units.push({ shots: [s.index], start: s.start + k * step, end: k === n - 1 ? s.end : s.start + (k + 1) * step });
  }
  // 2. 贪心合并：不超过 max
  const segs = [];
  let cur = null;
  for (const u of units) {
    if (cur && u.end - cur.start <= max) { cur.end = u.end; for (const i of u.shots) if (!cur.shots.includes(i)) cur.shots.push(i); }
    else { if (cur) segs.push(cur); cur = { shots: [...u.shots], start: u.start, end: u.end }; }
  }
  if (cur) segs.push(cur);
  // 3. 过短段与相邻段合并（合并后不超 max 才合并；都超的话保持原样，由上层延长/放弃）
  let changed = true;
  while (changed && segs.length > 1) {
    changed = false;
    for (let i = 0; i < segs.length; i++) {
      const d = segs[i].end - segs[i].start;
      if (d >= min) continue;
      const prev = i > 0 ? segs[i - 1] : null;
      const next = i < segs.length - 1 ? segs[i + 1] : null;
      const opts = [prev && { j: i - 1, d: segs[i].end - prev.start }, next && { j: i + 1, d: next.end - segs[i].start }].filter(Boolean).sort((a, b) => a.d - b.d);
      // 优先合并后不超 max；合不进去时允许放宽到 2×max（且不超引擎上限 30 秒），宁可这一段长一点也不让段与段重叠（DECISIONS D53）
      const cand = opts.find((c) => c.d <= max) || opts.find((c) => c.d <= Math.min(30, max * 2));
      if (!cand) continue;
      const lo = Math.min(i, cand.j), hi = Math.max(i, cand.j);
      const merged = { shots: [...new Set([...segs[lo].shots, ...segs[hi].shots])], start: segs[lo].start, end: segs[hi].end };
      segs.splice(lo, 2, merged);
      changed = true;
      break;
    }
  }
  // 4. 仍然过短（整条视频不足 min，或无法合并）：向后延长到 min（不超过总时长）
  const end = total ?? shots[shots.length - 1].end;
  return segs.map((s, index) => {
    let { start, end: e } = s;
    if (e - start < min) e = Math.min(end, start + min);
    if (e - start < min) start = Math.max(0, e - min);
    return { index, shotIndexes: s.shots, start: round3(start), end: round3(e), duration: round3(e - start) };
  });
}

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * 语义分段：优先按「AI 认定的段落边界」切，其次按「口播句子断点」切，
 * 都不满足才退回按镜头/时长机械切。
 *
 * 为什么要它：单镜头口播视频（如 32 秒一人一镜）用场景检测切不出任何切点，
 * 旧逻辑只能按 5 秒均分，7 段画面一样、喂给 LLM 的输入也一样，写出来的编辑指令必然重复。
 * 段落边界应该由内容决定，而不是由时长上限挤出来。
 *
 * @param {object[]} shots 镜头 [{index,start,end}]
 * @param {object} opts
 * @param {{start:number,end:number,part?:string,purpose?:string}[]} opts.parts AI 认定的段落（必带时间范围）
 * @param {{start:number,end:number,text?:string}[]} opts.sentences 口播句子（字级时间戳）
 * @param {number} opts.total 总时长
 * @param {number} opts.max 单段上限（默认 30 秒，模型允许的最大值）
 * @param {number} opts.min 单段下限（默认 4 秒，编辑模型要求）
 * @param {number[]} opts.hardCuts 硬边界（变装视频的换装时刻）：一定切开、永不跨过它合并（2026-12-18：卡点变装每套只有 0.5 秒，
 *   以前不到 min 秒就跨换装点并段，8 套挤进 1 段，模型一段里换不了 8 次衣服）。短于生成下限的段由生成时取「参考窗口」解决，不靠并段。
 * @returns {{index:number,shotIndexes:number[],start:number,end:number,duration:number,part?:string,purpose?:string,mixed?:boolean}[]}
 */
export function planSemanticSegments(shots, { parts = [], sentences = [], total, max = SEMANTIC_MAX_SEC, min = SEMANTIC_MIN_SEC, hardCuts = [] } = {}) {
  const end = total ?? shots?.[shots.length - 1]?.end ?? sentences?.[sentences.length - 1]?.end ?? 0;
  if (!(end > 0)) return [];

  // 1. 候选边界：段落边界优先，句子断点兜底，0 与结尾必选
  const cuts = new Set([0, end]);
  // 段落只校验「时间范围合法」，不在这里卡 min：AI 常给出 3~4 秒的收尾小段，
  // 直接丢掉会让这一段的角色/职责一起消失，后面按 min 合并时就少了一半语义。
  // 时长下限由第 3 步的合并统一处理。
  const validParts = (parts || [])
    .map((p) => ({ start: Number(p.start), end: Number(p.end), part: p.part, purpose: p.purpose }))
    .filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end) && p.end - p.start > 0.1 && p.start < end);
  const hard = [...new Set((hardCuts || []).map(Number).filter((t) => Number.isFinite(t) && t > 0.05 && t < end - 0.05).map(round3))].sort((a, b) => a - b);
  // AI 的段落边界离换装点很近（±0.6 秒内）时，吸附到换装点上：不然会切出一小截，合并时又被并过换装点
  const snap = (t) => { const h = hard.find((x) => Math.abs(x - t) <= 0.6); return h ?? t; };
  for (const p of validParts) { cuts.add(snap(Math.max(0, p.start))); cuts.add(snap(Math.min(end, p.end))); }
  for (const h of hard) cuts.add(h);
  if (!validParts.length) {
    // 没有可用段落：用句子断点当边界（句子是语义最小单位，不在句子中间切）
    for (const s of sentences || []) {
      const e = Number(s.end);
      if (Number.isFinite(e) && e > min && e < end - min) cuts.add(e);
    }
  }
  const bounds = [...cuts].filter((x) => x >= 0 && x <= end).sort((a, b) => a - b);

  // 2. 相邻边界拼成段，超上限的段在内部按句子断点二分，仍不行才均分
  const raw = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const s = bounds[i], e = bounds[i + 1];
    if (e - s < 1e-6) continue;
    raw.push(...splitTooLong(s, e, sentences, max, min));
  }

  // 3. 过短段并入相邻段（优先并进更短的那一侧，且不超 max）
  const merged = hard.length ? mergeShortAcrossHard(raw, hard, min, max) : [];
  if (!hard.length) for (const seg of raw) {
    if (merged.length) {
      const prev = merged[merged.length - 1];
      if (seg.end - seg.start < min || prev.end - prev.start < min) {
        if (seg.end - prev.start <= max) { prev.end = seg.end; continue; }
      }
    }
    merged.push({ ...seg });
  }
  // 首尾仍过短时向后/向前取够下限（有换装点时不这样做：会把相邻那一套的时间吃进来）
  if (merged.length && !hard.length) {
    if (merged[0].end - merged[0].start < min) merged[0].end = Math.min(end, merged[0].start + min);
    const last = merged[merged.length - 1];
    if (last.end - last.start < min) last.start = Math.max(0, last.end - min);
  }

  // 4. 贴上所属段落：一段可能吞并了 AI 定的好几个小段（比如末尾两个都不够下限、被并成一段），
  //    这时 part / purpose 要把它们合起来说，只保留中点那一支会让这段的编辑指令丢掉一半语义。
  return merged.map((seg, index) => {
    const owners = validParts.filter((p) => Math.min(seg.end, p.end) - Math.max(seg.start, p.start) > 0);
    const owned = owners.length ? owners : [bestOverlap(seg, validParts)].filter(Boolean);
    const part = joinDistinct(owned.map((p) => p.part));
    const purpose = joinDistinct(owned.map((p) => p.purpose));
    return {
      index,
      shotIndexes: shotsIndexesIn(shots, seg.start, seg.end),
      start: round3(seg.start),
      end: round3(seg.end),
      duration: round3(seg.end - seg.start),
      ...(part ? { part } : {}),
      ...(purpose ? { purpose } : {}),
      ...(hard.some((h) => h > seg.start + 0.05 && h < seg.end - 0.05) ? { mixed: true } : {}),
    };
  });
}

/**
 * 有硬边界时的短段合并：每次挑最短的那段（< min），只并进「不隔着硬边界」的邻居；
 * 两边都隔着硬边界（这一套连续出现不到 min 秒）就保持原样，不跨换装点（2026-12-18）。
 */
function mergeShortAcrossHard(raw, hard, min, max) {
  const segs = raw.map((x) => ({ ...x }));
  const isHard = (t) => hard.some((h) => Math.abs(h - t) < 1e-3);
  const short = new Set(); // 两边都是换装点、并不了的短段（保持原样）
  for (let guard = 0; guard < 500 && segs.length > 1; guard++) {
    let i = -1;
    for (let k = 0; k < segs.length; k++) if (!short.has(k) && segs[k].end - segs[k].start < min && (i < 0 || segs[k].end - segs[k].start < segs[i].end - segs[i].start)) i = k;
    if (i < 0) break;
    const opts = [];
    if (i > 0 && !isHard(segs[i].start)) opts.push({ j: i - 1, d: segs[i].end - segs[i - 1].start });
    if (i < segs.length - 1 && !isHard(segs[i].end)) opts.push({ j: i + 1, d: segs[i + 1].end - segs[i].start });
    opts.sort((a, b) => a.d - b.d);
    const c = opts.find((o) => o.d <= max);
    if (!c) { short.add(i); if (short.size >= segs.length) break; continue; }
    short.clear();
    const lo = Math.min(i, c.j), hi = Math.max(i, c.j);
    segs.splice(lo, 2, { start: segs[lo].start, end: segs[hi].end });
  }
  return segs;
}

/** 去重后按原顺序拼起来（分段被合并时，多个段落的角色都要留着） */
function joinDistinct(xs, sep = ' + ') {
  const out = [];
  for (const x of xs) {
    const s = String(x || '').trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out.join(sep);
}

/** 超过上限的一段：先找句子断点二分，找不到再均分 */
function splitTooLong(start, end, sentences, max, min) {
  if (end - start <= max) return [{ start, end }];
  const inner = (sentences || [])
    .map((s) => Number(s.end))
    .filter((t) => Number.isFinite(t) && t > start + min && t < end - min);
  if (inner.length) {
    // 选最接近「均分点」的句子断点，递归处理两侧
    const target = start + (end - start) / 2;
    const cut = inner.reduce((best, t) => (Math.abs(t - target) < Math.abs(best - target) ? t : best), inner[0]);
    if (cut > start + min && cut < end - min) return [...splitTooLong(start, cut, sentences, max, min), ...splitTooLong(cut, end, sentences, max, min)];
  }
  const n = Math.ceil((end - start) / max);
  const step = (end - start) / n;
  const out = [];
  for (let k = 0; k < n; k++) out.push({ start: start + k * step, end: k === n - 1 ? end : start + (k + 1) * step });
  return out;
}

function bestOverlap(seg, parts) {
  let best = null, bestLen = 0;
  for (const p of parts) {
    const ov = Math.min(seg.end, p.end) - Math.max(seg.start, p.start);
    if (ov > bestLen) { bestLen = ov; best = p; }
  }
  return bestLen > 0 ? best : null;
}

function shotsIndexesIn(shots, start, end) {
  if (!shots?.length) return [];
  const out = [];
  for (const s of shots) {
    const ov = Math.min(end, s.end) - Math.max(start, s.start);
    if (ov > Math.min(0.2, (s.end - s.start) * 0.3)) out.push(s.index);
  }
  return out.length ? out : shots.filter((s) => (s.start + s.end) / 2 >= start && (s.start + s.end) / 2 <= end).map((s) => s.index);
}
