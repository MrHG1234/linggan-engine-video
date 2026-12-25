// 变装视频（2026-12-17）：原片里人物换了好几套衣服（卡点变装 / 前后对比 / 多款展示）。
// 这里只放纯函数：免费的文字信号、要不要花钱看穿搭、送哪几帧、把 AI 的分组整理成「每套出现在哪」。
import { similarity } from './text.js';

/** 标题 / 话题 / 音乐名里像换装的词 */
export const OUTFIT_WORDS = /变装|换装|卡点|一衣多穿|穿搭|ootd|outfit|换衣|上身效果|试穿|\blook\b/i;

const r3 = (x) => Math.round(Number(x) * 1000) / 1000;

/** 抖音条目上能拿到的文字（标题、描述、话题、音乐名） */
function itemText(item) {
  const it = item || {};
  const tags = Array.isArray(it.hashtags) ? it.hashtags.join(' ') : String(it.hashtags || '');
  return [it.title, it.desc, tags, it.music?.title, typeof it.music === 'string' ? it.music : ''].filter(Boolean).join(' ');
}

/**
 * 确认页 / 找爆款用的免费提示：只看文字，不花钱。
 * @returns {{ likely: boolean, words: string[] }}
 */
export function outfitHint(item) {
  const t = itemText(item);
  const words = [...new Set((t.match(new RegExp(OUTFIT_WORDS.source, 'gi')) || []).map((x) => x.toLowerCase()))];
  return { likely: words.length > 0, words };
}

/**
 * 看完逐镜头画面后，要不要再花一次钱「看穿搭」：只有像换装的视频才看。
 * @param {{ item?: object, shots: {index:number,start:number,end:number,vision?:object}[], industry?: string }} x
 * @returns {{ run: boolean, reason: string }}
 */
export function outfitPrefilter({ item, shots = [], industry = '' } = {}) {
  const people = shots.filter((s) => s.vision?.faceVisible || String(s.vision?.outfit || '').trim());
  if (!people.length) return { run: false, reason: '画面里没有人' };
  if (shots.some((s) => s.vision?.outfitChangeInShot === true)) return { run: true, reason: '有镜头里前后衣服不一样' };
  // 单个长镜头也可能是卡点变装（换装靠遮挡 / 转身，镜头检测切不出来）：长镜头会按间隔抽帧看，所以标题像换装就看
  const longOne = people.some((s) => s.end - s.start > 4);
  if (people.length < 2 && !longOne) return { run: false, reason: '只有一个有人的短镜头' };
  const hint = outfitHint(item);
  if (hint.likely) return { run: true, reason: `标题/话题里有「${hint.words.join('、')}」` };
  if (people.length < 2) return { run: false, reason: '只有一个有人的镜头，标题也不像换装' };
  const outfits = people.map((s) => String(s.vision?.outfit || '').trim()).filter(Boolean);
  for (let i = 1; i < outfits.length; i++) {
    if (outfits[i] !== outfits[i - 1] && similarity(outfits[i], outfits[i - 1]) < 0.35) return { run: true, reason: '前后镜头的穿搭描述差别很大' };
  }
  const avg = shots.reduce((a, s) => a + (s.end - s.start), 0) / Math.max(1, shots.length);
  if (/服饰/.test(industry) && shots.length >= 4 && avg <= 1.5) return { run: true, reason: '服饰类快切视频' };
  return { run: false, reason: '不像换装视频' };
}

/**
 * 送给「看穿搭」的帧：每个镜头 1 张中间帧；超过 2 秒的镜头再加首尾帧（镜头里面可能转圈换装）。
 * sample=true 时，长镜头改成从原视频里按固定间隔抽（这些帧 kind='sample'、key=null，调用方自己从原视频取图）：
 *   卡点变装常被镜头检测当成一个长镜头（换装是快速遮挡 / 转身，不是硬切），只看首中尾 3 张会错过中间那一套。
 *   间隔 = 长镜头总时长 / 剩下的帧数，最密 0.5 秒一张。
 * 超过上限时，先保住「穿搭描述变了」两侧的中间帧，其余均匀抽。
 * @returns {{ shot:number, kind:'first'|'mid'|'last'|'sample', t:number, key:string|null, label:string }[]}
 */
export function pickLookFrames(shots = [], max = 32, { sample = false, minStep = 0.5 } = {}) {
  const all = [];
  const long = shots.filter((s) => s.end - s.start > 2);
  const shortN = shots.length - long.length;
  const longSec = long.reduce((a, s) => a + (s.end - s.start), 0);
  const step = sample && long.length ? Math.max(minStep, longSec / Math.max(long.length * 3, max - shortN)) : 0;
  for (const s of shots) {
    const kf = s.keyframes || {};
    const d = s.end - s.start;
    const push = (kind, t) => { if (kf[kind]) all.push({ shot: s.index, kind, t: r3(t), key: kf[kind] }); };
    if (d > 2 && step) {
      const n = Math.max(3, Math.floor(d / step));
      for (let k = 0; k < n; k++) all.push({ shot: s.index, kind: 'sample', t: r3(s.start + (k + 0.5) * (d / n)), key: null });
    } else if (d > 2) { push('first', s.start + Math.min(0.2, d * 0.1)); push('mid', (s.start + s.end) / 2); push('last', s.end - Math.min(0.2, d * 0.1)); }
    else if (kf.mid) push('mid', (s.start + s.end) / 2);
    else push(kf.first ? 'first' : 'last', (s.start + s.end) / 2);
  }
  let picked = all;
  if (all.length > max) {
    const must = new Set();
    for (let i = 1; i < shots.length; i++) {
      const a = String(shots[i - 1].vision?.outfit || ''), b = String(shots[i].vision?.outfit || '');
      if (a && b && a !== b && similarity(a, b) < 0.5) for (const f of all) if ((f.shot === shots[i - 1].index || f.shot === shots[i].index) && f.kind !== 'first') must.add(f);
    }
    const mustArr = [...must].slice(0, max);
    const rest = all.filter((f) => !must.has(f));
    const left = max - mustArr.length;
    const even = [];
    for (let k = 0; k < left && rest.length; k++) even.push(rest[left === 1 ? 0 : Math.round((k * (rest.length - 1)) / (left - 1))]);
    picked = [...new Set([...mustArr, ...even])].sort((a, b) => a.t - b.t);
  }
  return picked.map((f) => ({ ...f, label: `#${f.shot} ${f.t.toFixed(1)}s` }));
}

const ROLES = ['变装前', '主推', '搭配展示'];
const KINDS = ['卡点变装', '前后对比', '多款展示'];

/**
 * 把「看穿搭」的结果整理成每套衣服出现在哪（时间由镜头推算，不用 AI 报的秒数）。
 * @param {object} data AI 输出 { isOutfitChange, kind, confidence, looks[{id,desc,role}], frames[{label,look}] }
 * @param {{index:number,start:number,end:number,keyframes?:object}[]} shots
 * @param {{shot:number,kind:string,t:number,key:string,label:string}[]} frames 实际送出去的帧（pickLookFrames）
 * @param {{ minConfidence?: number, total?: number }} opts
 * @returns {{ detected: boolean, reason?: string, kind?: string, confidence?: number, items?: object[], changes?: object[], runs?: object[] }}
 */
export function normalizeLooks(data, shots = [], frames = [], { minConfidence = 0.6, total, trusted = false } = {}) {
  const no = (reason, extra = {}) => ({ detected: false, reason, ...extra });
  if (!data || typeof data !== 'object') return no('没有结果');
  const conf = Number.isFinite(Number(data.confidence)) ? Math.max(0, Math.min(1, Number(data.confidence))) : 0;
  if (data.isOutfitChange === false || data.kind === '无') return no('看下来只有一套', { confidence: conf });
  if (conf < minConfidence) return no(`把握不够（${conf}）`, { confidence: conf });
  const looksIn = (Array.isArray(data.looks) ? data.looks : []).filter((x) => x && Number.isFinite(Number(x.id)));
  const ids = new Set(looksIn.map((x) => Number(x.id)));
  // 1. 每张送出去的帧属于哪套（没给 / 给了不存在的套号 → 跟前一张，开头没有就跟后一张）
  const byLabel = new Map((Array.isArray(data.frames) ? data.frames : []).map((x) => [String(x?.label || '').trim(), Number(x?.look)]));
  const fr = frames.map((f) => ({ ...f, look: ids.has(byLabel.get(f.label)) ? byLabel.get(f.label) : null })).sort((a, b) => a.t - b.t);
  for (let i = 0; i < fr.length; i++) if (fr[i].look == null && i > 0) fr[i].look = fr[i - 1].look;
  for (let i = fr.length - 1; i >= 0; i--) if (fr[i].look == null && i < fr.length - 1) fr[i].look = fr[i + 1].look;
  if (!fr.length || fr.every((f) => f.look == null)) return no('分组结果对不上送出去的图', { confidence: conf });
  // 2. 按镜头切出时间片：镜头里前后帧不一样 → 在两帧之间的中点切开（这种换装点是估的，记 cutInShot）
  const pieces = [];
  const nearest = (t) => fr.reduce((b, f) => (Math.abs(f.t - t) < Math.abs(b.t - t) ? f : b), fr[0]).look;
  for (const s of shots) {
    const fs = fr.filter((f) => f.shot === s.index);
    if (!fs.length) { pieces.push({ start: s.start, end: s.end, look: nearest((s.start + s.end) / 2), cutInShot: false }); continue; }
    let cur = s.start;
    for (let i = 0; i < fs.length - 1; i++) {
      if (fs[i + 1].look !== fs[i].look) { const cut = r3((fs[i].t + fs[i + 1].t) / 2); pieces.push({ start: cur, end: cut, look: fs[i].look, cutInShot: true }); cur = cut; }
    }
    pieces.push({ start: cur, end: s.end, look: fs[fs.length - 1].look, cutInShot: false });
  }
  const end = Number.isFinite(Number(total)) && total > 0 ? Number(total) : (shots[shots.length - 1]?.end ?? 0);
  // 3. 合并成连续区间（approx = 这一段的开头是镜头内估出来的换装点）；一闪而过（< 0.3 秒）的并进相邻段
  const mergeRuns = (ps) => {
    const out = [];
    for (const p of ps) {
      const last = out[out.length - 1];
      if (last && last.look === p.look) { last.end = p.end; last.cutInShot = p.cutInShot; continue; }
      out.push({ start: p.start, end: p.end, look: p.look, cutInShot: p.cutInShot, approx: last ? !!last.cutInShot : false });
    }
    return out;
  };
  let runs = mergeRuns(pieces);
  for (let guard = 0; guard < 50 && runs.length > 1; guard++) {
    const i = runs.findIndex((r) => r.end - r.start < 0.3);
    if (i < 0) break;
    runs[i].look = runs[i > 0 ? i - 1 : i + 1].look;
    runs = mergeRuns(runs);
  }
  if (runs.length) { runs[0].start = 0; runs[runs.length - 1].end = r3(end || runs[runs.length - 1].end); }
  // 4. 重新编号（按第一次出现的先后），去掉没出现的套
  const order = [];
  for (const r of runs) if (!order.includes(r.look)) order.push(r.look);
  if (order.length < 2) return no('看下来只有一套', { confidence: conf });
  const newId = new Map(order.map((id, i) => [id, i + 1]));
  runs = runs.map((r) => ({ look: newId.get(r.look), start: r3(r.start), end: r3(r.end), approx: !!r.approx }));
  const items = order.map((oldId, i) => {
    const src = looksIn.find((x) => Number(x.id) === oldId) || {};
    const rs = runs.filter((r) => r.look === i + 1);
    const shotIdx = [...new Set(shots.filter((s) => rs.some((r) => Math.min(r.end, s.end) - Math.max(r.start, s.start) > 0.05)).map((s) => s.index))];
    const thumb = fr.find((f) => newId.get(f.look) === i + 1);
    return {
      id: i + 1,
      desc: String(src.desc || '').slice(0, 60) || `第 ${i + 1} 套`,
      role: ROLES.includes(src.role) ? src.role : '主推',
      ranges: rs.map((r) => [r.start, r.end]),
      seconds: r3(rs.reduce((a, r) => a + (r.end - r.start), 0)),
      shotIndexes: shotIdx,
      thumbKey: thumb?.key || null,
      thumbLabel: thumb?.label || null, // 抽出来的帧没有现成的图，调用方按这个标注把那一帧存下来当缩略图
      approx: rs.some((r) => r.approx),
    };
  });
  // 只多出一套、又不到 1 秒：多半是误判（一闪而过的镜头），按不是变装处理。
  // 2026-12-23 线上 prj_098ac9bd：卡点变装 13 套、每套 0.5 秒，被这条规则否掉 → 整条只换了一套。
  // 认出 3 套以上、或类型已定为卡点变装（trusted）时，每套短正是卡点的特征，不再否掉
  if (!trusted && items.length < 3 && items.slice(1).every((x) => x.seconds < 1)) return no('其它几套都一闪而过', { confidence: conf });
  const changes = runs.slice(1).map((r, i) => ({ at: r.start, from: runs[i].look, to: r.look, approx: r.approx }));
  return { detected: true, kind: KINDS.includes(data.kind) ? data.kind : '卡点变装', confidence: conf, items, changes, runs };
}

/**
 * 换装点对齐到原片真实的转场帧（2026-12-19）：看图认出来的换装点是两张抽帧的中点，卡点变装每套只有 0.5 秒，
 * 会系统性偏早 0.1~0.3 秒——整条生成时模型照提示词里的时间换装，偏差就带进成片（卡点越往后越早）。
 * cuts：detectCuts 量出来的原片转场时刻（帧差峰值那一帧 = 新衣服第一帧）。每个换装点找 maxOff 秒内最近的、没被用过的转场。
 */
export function snapLooksToCuts(looks, cuts = [], { maxOff = 0.35 } = {}) {
  if (!looks?.detected || !Array.isArray(looks.changes) || !cuts.length) return { looks, snapped: 0 };
  const used = new Set();
  const moved = new Map(); // 旧时间 → 新时间
  const changes = looks.changes.map((c) => {
    let best = -1, bd = Infinity;
    cuts.forEach((t, i) => { const d = Math.abs(t - c.at); if (!used.has(i) && d < bd) { bd = d; best = i; } });
    if (best < 0 || bd > maxOff) return c;
    used.add(best);
    const at = Math.round(cuts[best] * 1000) / 1000;
    moved.set(c.at, at);
    return { ...c, at, approx: false, snapped: true };
  });
  if (!moved.size) return { looks, snapped: 0 };
  const mv = (t) => { for (const [a, b] of moved) if (Math.abs(a - t) < 1e-3) return b; return t; };
  const runs = (looks.runs || []).map((r) => ({ ...r, start: mv(r.start), end: mv(r.end), approx: moved.has(r.start) ? false : r.approx }));
  const items = looks.items.map((x) => {
    const ranges = (x.ranges || []).map(([a, b]) => [mv(a), mv(b)]);
    return { ...x, ranges, seconds: Math.round(ranges.reduce((s, [a, b]) => s + (b - a), 0) * 1000) / 1000, approx: false };
  });
  return { looks: { ...looks, items, changes, runs, cutsSnapped: moved.size }, snapped: moved.size };
}

/**
 * 开头那一套 = 「变装前」（2026-12-25 用户定，D104）：模特先穿和原片一样的衣服，第一次转场才换成客户选的。
 * 不看 AI 给的 role——线上那条 13 套没有一套标成变装前，结果一开场就换上了客户的衣服。
 * outfit = 类型已定为卡点变装；没定类型、AI 又看成一件件展示的（多款展示）不动。
 */
export function markBefore(looks, { outfit = false } = {}) {
  if (!looks?.detected || !looks.items?.length || (!outfit && looks.kind === '多款展示')) return looks;
  const allBefore = looks.items.slice(1).every((x) => x.role === '变装前'); // 全标成变装前就没有一套能换了
  return { ...looks, items: looks.items.map((x, i) => (i === 0 ? { ...x, role: '变装前' } : allBefore ? { ...x, role: '主推' } : x)) };
}

/**
 * 衣服不够时只做前面够的那几套（2026-12-25 用户定，D102）：在「放不下的那一套」第一次出现的地方截断，后面的原片不用。
 * have = 客户 @ 了几件；变装前那套穿和原片一样的衣服、不占件数；maxItems = 最多做几套（整条生成一次最多收 10 张定妆照）。
 * 返回 { looks, cutAt, from, to }；够用、截完剩不到 2 套（看不出换装）或不到 2 秒（视频模型最短 2 秒）返回 null。
 */
export function trimLooks(looks, have, { maxItems = Infinity } = {}) {
  if (!looks?.detected || !(have > 0)) return null;
  let n = 0;
  const stop = looks.items.findIndex((x, i) => { if (x.role !== '变装前') n++; return n > have || i >= maxItems; });
  if (stop < 2) return null; // -1 = 都放得下；0 / 1 = 截完只剩一套
  const cutAt = looks.items[stop].ranges[0][0];
  if (cutAt < 2) return null;
  const clip = (rs) => rs.filter(([a]) => a < cutAt - 1e-3).map(([a, b]) => [a, Math.min(b, cutAt)]);
  const items = looks.items.slice(0, stop).map((x) => { const ranges = clip(x.ranges); return { ...x, ranges, seconds: r3(ranges.reduce((s, [a, b]) => s + (b - a), 0)) }; });
  return {
    looks: { ...looks, items, changes: (looks.changes || []).filter((c) => c.at < cutAt - 1e-3), runs: (looks.runs || []).filter((r) => r.start < cutAt - 1e-3).map((r) => ({ ...r, end: Math.min(r.end, cutAt) })) },
    cutAt, from: looks.items.length, to: stop,
  };
}

/** 一段时间范围里每套各占哪一截（给 segments.look_spans）；不是变装视频返回 null */
export function lookSpansOf(looks, start, end) {
  if (!looks?.detected || !Array.isArray(looks.runs)) return null;
  const out = [];
  for (const r of looks.runs) {
    const a = Math.max(start, r.start), b = Math.min(end, r.end);
    if (b - a > 0.05) out.push({ look: r.look, start: r3(a), end: r3(b) });
  }
  return out.length ? out : null;
}
