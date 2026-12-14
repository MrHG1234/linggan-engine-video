// 把镜头合并成「生成段」：沿镜头边界切，满足视频编辑模型时长限制（参考 plan_segments.py）。
// Seedance 2.5 编辑：参考视频 4~30.2 秒（实测）；Kling 4.0：3~30 秒。
export const SEGMENT_MAX_SEC = 5; // 补充说明 2：小样 3~5 秒一段（引擎上限 30、下限 4）
export const SEGMENT_MIN_SEC = 4;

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
