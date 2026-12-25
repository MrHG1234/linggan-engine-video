// 字幕与花字（补充说明 2 §5；2026-12-08 拍板 P7）：读原片文字 → 逐段文字契约 → 两条渲染路径（默认：干净画面 + 代码叠字；可切：模型直接写字）。
// P7：花字的内容照旧按契约，样式和位置按全片统一的「风格锚」排版（参考原片气质，不逐处照抄原片坐标和样式）。
import { findTaboo, AD_LAW_WORDS } from '@lj/shared';

const FRAME_ORDER = ['first', 'mid', 'last'];

/**
 * 把逐镜头视觉标注里的屏幕文字整理成带时间的列表。
 * 时间按实际送给 AI 的帧推算（vision.framesSent，没有就当三帧都送了）：
 * 每张送出的帧「管」它和相邻帧中点之间的那段时间；文字时间 = 它出现的那几帧所管时段的并集；
 * 只送 1 张、或者 frames 和送出帧没有交集 → 整个镜头。
 */
export function collectTexts(shots) {
  const out = [];
  for (const sh of shots || []) {
    const sent = Array.isArray(sh.vision?.framesSent) && sh.vision.framesSent.length ? FRAME_ORDER.filter((k) => sh.vision.framesSent.includes(k)) : FRAME_ORDER;
    const at = { first: sh.start, mid: (sh.start + sh.end) / 2, last: sh.end };
    const span = {};
    sent.forEach((k, i) => {
      const left = i === 0 ? sh.start : (at[sent[i - 1]] + at[k]) / 2;
      const right = i === sent.length - 1 ? sh.end : (at[k] + at[sent[i + 1]]) / 2;
      span[k] = [left, right];
    });
    for (const [k, t] of (sh.vision?.texts || []).entries()) {
      if (!t?.text) continue;
      const want = Array.isArray(t.frames) && t.frames.length ? t.frames.filter((f) => span[f]) : [];
      const used = want.length ? want : sent;
      // 量过实际出现时间（measureTextSpans）的以量的为准；否则按送出帧推算
      const measured = Array.isArray(t.span) && t.span.length === 2 && t.span.every(Number.isFinite) ? t.span : null;
      const start = measured ? measured[0] : Math.min(...used.map((f) => span[f][0]));
      const end = measured ? measured[1] : Math.max(...used.map((f) => span[f][1]));
      const box = t.box && [t.box.x, t.box.y, t.box.w, t.box.h].every((v) => Number.isFinite(Number(v))) ? { x: clamp(t.box.x), y: clamp(t.box.y), w: clamp(t.box.w), h: clamp(t.box.h) } : { x: 0.1, y: 0.06, w: 0.8, h: 0.06 };
      out.push({ id: `t${sh.index}_${k}`, shotIndex: sh.index, text: String(t.text).slice(0, 60), box, style: t.style || '其他', start: r2(start), end: r2(Math.max(end, start + 0.6)), ...(t.boxUnsure ? { boxUnsure: true } : {}), ...(Array.isArray(t.lines) && t.lines.length > 1 ? { lines: t.lines } : {}) });
    }
  }
  return out;
}
const clamp = (v) => Math.max(0, Math.min(1, Number(v)));

// —— 文字实际出现时间（2026-12-17）——
// 每个镜头只送首/中/尾三帧给 AI 认字，长镜头里只在开头出现几秒的标题会被算成「从开头到中点」（例：标题只有 4 秒，被算成 0~81 秒），
// 后面每段的提示词都让模型画标题。这里用代码量一遍：在文字框里每 0.5 秒取一张小灰度图，和认出文字那一帧比，
// 变化像素超过一定比例就算文字没了。纯代码，不花钱。

/** 该量的文字：非字幕（标题/花字/标签）、推算出来超过 minSec 秒的 */
export function textsToMeasure(shots, { minSec = 2.5 } = {}) {
  const out = [];
  for (const t of collectTexts(shots)) {
    if (t.style === '字幕' || t.end - t.start <= minSec) continue;
    const sh = (shots || []).find((x) => x.index === t.shotIndex);
    if (!sh) continue;
    const k = Number(String(t.id).split('_').pop());
    const vt = sh.vision?.texts?.[k];
    const pts = { first: sh.start + Math.min(0.05, (sh.end - sh.start) / 4), mid: (sh.start + sh.end) / 2, last: Math.max(sh.start, sh.end - 0.08) };
    const seen = (Array.isArray(vt?.frames) ? vt.frames : []).filter((f) => pts[f] != null);
    const refT = pts[seen[0] || sh.vision?.framesSent?.[0] || 'first'];
    out.push({ id: t.id, text: t.text, shotIndex: sh.index, k, box: t.box, shotStart: sh.start, shotEnd: sh.end, refT, start: t.start, end: t.end });
  }
  return out;
}

const plainText = (s) => String(s || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
/**
 * 用专用 OCR 的字行校准一处文字的框（2026-12-23）：通用视觉模型给的框会偏（线上 prj_098ac9bd 偏高 15% 画面，去字涂在了脸上、标题反而没擦）。
 * lines：parseOcr 的结果 [{ text, box:[x0,y0,x1,y1] }]。返回合并后的 { x, y, w, h }；对不上返回 null。
 */
export function matchTextBox(text, lines = [], pad = 0.006) {
  const want = plainText(text);
  if (!want) return null;
  const hit = (lines || []).filter((l) => {
    const s = [...plainText(l.text)];
    if (!s.length || (s.length < 2 && [...want].length > 1)) return false;
    return s.filter((c) => want.includes(c)).length / s.length >= 0.7;
  });
  const got = new Set(hit.flatMap((l) => [...plainText(l.text)]));
  const uniq = [...new Set(want)];
  if (!hit.length || uniq.filter((c) => got.has(c)).length / uniq.length < 0.5) return null;
  const x0 = clamp(Math.min(...hit.map((l) => l.box[0])) - pad), y0 = clamp(Math.min(...hit.map((l) => l.box[1])) - pad);
  const x1 = clamp(Math.max(...hit.map((l) => l.box[2])) + pad), y1 = clamp(Math.max(...hit.map((l) => l.box[3])) + pad);
  return { x: r4(x0), y: r4(y0), w: r4(x1 - x0), h: r4(y1 - y0) };
}

/** 原片这句字是怎么断行的（按 OCR 读到的行）：返回 ['答应我！','这个春天就这么穿']；只有一行、或和原文对不齐返回 null */
export function textRows(text, lines = []) {
  const want = plainText(text);
  const hit = (lines || []).filter((l) => plainText(l.text) && want.includes(plainText(l.text))).sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const rows = [];
  for (const l of hit) {
    const last = rows[rows.length - 1]; const mid = (l.box[1] + l.box[3]) / 2;
    if (last && mid < last.y1) { last.parts.push(l); last.y1 = Math.max(last.y1, l.box[3]); } else rows.push({ y1: l.box[3], parts: [l] });
  }
  const got = rows.map((r) => r.parts.sort((a, b) => a.box[0] - b.box[0]).map((l) => plainText(l.text)).join(''));
  if (got.length < 2 || got.join('') !== want) return null;
  // 按每行的字数切原文，标点跟着前一个字走
  const out = ['']; let k = 0, used = 0;
  for (const ch of String(text)) {
    const n = [...plainText(ch)].length;
    if (n && used >= [...got[k]].length && k < got.length - 1) { k++; used = 0; out.push(''); }
    used += n; out[k] += ch;
  }
  return out.map((x) => x.trim());
}

/**
 * 哪一帧都没认全每一行时的退路：框的高度明显不止一行、文字中间又有标点 → 在最靠中间的标点后面断成两行；其他情况不断。
 * 2026-12-25 线上 prj_489ae326：只看一帧认断行，那一帧没认全，两行的标题排成了一行小字。
 */
export function rowsByShape(text, box, aspect = 9 / 16) {
  const s = String(text || '').trim(); const n = [...plainText(s)].length;
  if (!box || n < 4) return null;
  if ((box.h / box.w) / aspect < (1.3 / n) * 2.2) return null; // 只排一行时：字宽 = 框宽 / 字数，行高约 1.3 个字
  const cut = [...s.matchAll(/[，。！？、；：,.!?;:~～\s]+/g)].map((m) => m.index + m[0].length).filter((i) => i < s.length && plainText(s.slice(0, i)) && plainText(s.slice(i)));
  if (!cut.length) return null;
  const off = (i) => Math.abs([...plainText(s.slice(0, i))].length - n / 2);
  const at = cut.reduce((a, b) => (off(b) < off(a) ? b : a));
  return [s.slice(0, at).trim(), s.slice(at).trim()];
}

/**
 * 每处文字的准确框和出现时间。readAt(秒) → OCR 字行 | null（没读成）；mapN(列表, fn) 限并发执行。
 * 从认出文字那一帧往两边找：连续 2 次读不到才算没了，边界再对半细找 3 次。
 */
export async function calibrateTexts(list, readAt, mapN = (items, fn) => Promise.all(items.map(fn)), { minStep = 0.5, maxProbes = 12 } = {}) {
  const out = {}; const firstBox = new Map();
  const refs = [...new Set(list.map((t) => t.refT))];
  await mapN(refs, (t) => readAt(t));
  const todo = [];
  for (const t of list) {
    const lines = await readAt(t.refT);
    if (lines === null) continue;
    const box = matchTextBox(t.text, lines);
    const rows = box ? textRows(t.text, lines) : null;
    out[t.id] = box ? { box, ...(rows ? { lines: rows } : {}) } : null;
    if (box) firstBox.set(t.id, box);
    if (box && t.shotEnd - t.shotStart > 1) todo.push(t);
  }
  const gridOf = (t) => {
    const len = t.shotEnd - t.shotStart; const n = Math.max(2, Math.min(maxProbes * 2, Math.floor(len / minStep)));
    const a = t.shotStart + 0.05, b = t.shotEnd - 0.1;
    return Array.from({ length: n }, (_, i) => r2(a + ((b - a) * i) / (n - 1)));
  };
  await mapN([...new Set(todo.flatMap(gridOf))], (t) => readAt(t));
  await mapN(todo, async (t) => {
    const boxes = [out[t.id].box];
    const seen = async (at) => {
      const l = await readAt(at); if (l === null) return null;
      const b = matchTextBox(t.text, l); if (!b) return false;
      boxes.push(b);
      if (!out[t.id].lines) { const rows = textRows(t.text, l); if (rows) out[t.id].lines = rows; } // 认出它的那一帧没认全每一行：别的帧补上
      return true;
    };
    const grid = gridOf(t);
    const walk = async (pts, edge) => {
      let hit = t.refT; let miss = null; let n = 0;
      for (const at of pts) {
        const ok = await seen(at);
        if (ok === null) continue;
        if (ok) { hit = at; miss = null; n = 0; } else { if (miss === null) miss = at; if (++n >= 2) break; }
      }
      if (miss === null) return edge;
      for (let k = 0; k < 3; k++) { const m = r2((hit + miss) / 2); const ok = await seen(m); if (ok === null) break; if (ok) hit = m; else miss = m; }
      return miss;
    };
    const end = await walk(grid.filter((x) => x > t.refT), t.shotEnd);
    const start = await walk(grid.filter((x) => x < t.refT).reverse(), t.shotStart);
    const x0 = Math.min(...boxes.map((b) => b.x)), y0 = Math.min(...boxes.map((b) => b.y));
    const x1 = Math.max(...boxes.map((b) => b.x + b.w)), y1 = Math.max(...boxes.map((b) => b.y + b.h));
    out[t.id] = { ...out[t.id], box: { x: r4(x0), y: r4(y0), w: r4(x1 - x0), h: r4(y1 - y0) }, span: [r2(start), r2(end)] };
  });
  for (const t of list) { const o = out[t.id]; if (o && !o.lines) { const rows = rowsByShape(t.text, firstBox.get(t.id)); if (rows) o.lines = rows; } }
  return out;
}

/** 两张小灰度图之间「明显变了」的像素比例 */
export function changedRatio(a, b, pix = 40) {
  const n = Math.min(a.length, b.length);
  if (!n) return 1;
  let c = 0;
  for (let i = 0; i < n; i++) if (Math.abs(a[i] - b[i]) > pix) c++;
  return c / n;
}

/**
 * 从认出文字那一帧往前、往后找：连续 gap 张都「明显变了」才算文字没了（手挡一下、闪一下不算）。
 * 返回 [开始秒, 结束秒]；量不出来返回 null。
 */
export function textRunAround({ start, step, frames }, refT, { thr = 0.04, pix = 40, gap = 2 } = {}) {
  if (!frames?.length) return null;
  const ri = Math.max(0, Math.min(frames.length - 1, Math.round((refT - start) / step)));
  const same = (i) => changedRatio(frames[i], frames[ri], pix) < thr;
  const walk = (dir) => {
    let last = ri, miss = 0;
    for (let i = ri + dir; i >= 0 && i < frames.length; i += dir) {
      if (same(i)) { last = i; miss = 0; } else if (++miss >= gap) break;
    }
    return last;
  };
  const i0 = walk(-1), i1 = walk(1);
  const s = i0 === 0 ? start : start + (i0 - 0.5) * step;
  const e = i1 === frames.length - 1 ? start + frames.length * step : start + (i1 + 0.5) * step;
  return [r2(Math.max(start, s)), r2(e)];
}
const r2 = (x) => Math.round(x * 100) / 100;
const r4 = (x) => Math.round(x * 10000) / 10000;

/** 契约落地前的代码检查：广告法禁用词过滤、删空、字数控制（字数和原文相近即可，排版统一另做） */
export function normalizeContract(texts, data, extraTaboo = []) {
  const byId = new Map((data?.items || []).map((x) => [String(x.id), x]));
  return texts.map((t) => {
    const c = byId.get(t.id) || { action: t.style === '字幕' ? 'delete' : 'keep', text: t.text };
    let action = ['keep', 'replace', 'delete'].includes(c.action) ? c.action : 'keep';
    let text = action === 'delete' ? '' : action === 'keep' ? t.text : String(c.text || '').trim();
    if (action === 'replace' && !text) action = 'delete';
    const bad = findTaboo(text, extraTaboo);
    if (bad.length) action = 'delete'; // 合规优先：含广告法禁用词的文字直接不上屏（删词容易改成病句）
    const max = Math.max(8, Math.ceil([...t.text].length * 1.5));
    if ([...text].length > max) text = [...text].slice(0, max).join('');
    return { ...t, action, text: action === 'delete' ? '' : text, original: t.text };
  });
}

/**
 * 卡点变装：原片的标题 / 花字照原样放回去，一字不改（2026-12-25，D102）。
 * 走过的弯路：D101 之前让 AI 改写成一句新的 → 客户觉得「莫名其妙多了一个字幕」；D101 改成只擦不加 → 「对标视频的字幕不见了」。
 * 用自己口播稿的作品不算，照口播的规则走。
 */
export const keepsOriginalTexts = (p) => !p?.storyboard?.timeline?.custom && !!(p?.storyboard?.outfitWhole || p?.settings?.videoType === 'outfit');
/**
 * 照原样放回去的：标题、花字，以及没人说话时画面上的字幕。标签 / 价格 / 水印说的是原片的商品和作者，不放。
 * 框没校准到的（boxUnsure）没从参考视频里擦掉，再加一遍会叠成两行，也不放。
 * changes：换装时间点。文字结束时间量出来有零点几秒误差，贴到最近的换装点上，不让标题在下一套上多留一帧。
 */
export function originalContract(texts, { speaking = false, changes = [] } = {}) {
  const keep = (t) => !t.boxUnsure && (['标题', '花字'].includes(t.style) || (t.style === '字幕' && !speaking));
  return normalizeContract(texts || [], { items: (texts || []).map((t) => ({ id: t.id, action: keep(t) ? 'keep' : 'delete' })).map((x, i) => ({ ...x, text: texts[i].text })) })
    .map((t) => { if (t.action === 'delete') return t; const at = changes.find((c) => Math.abs(c.at - t.end) < 0.15 && c.at > t.start)?.at; return { ...t, verbatim: true, end: at ?? t.end }; });
}

/** 文字检查（不对客户展示）：违禁词、残留原文、出画 */
export function checkContract(items) {
  const issues = [];
  for (const it of items) {
    if (it.action === 'delete') continue;
    if (findTaboo(it.text).length) issues.push({ id: it.id, issue: `含禁用词：${findTaboo(it.text).join('、')}` });
    if (it.action === 'replace' && it.text === it.original) issues.push({ id: it.id, issue: '应替换却和原文一样' });
    if (it.box.x + it.box.w > 1.001 || it.box.y + it.box.h > 1.001) issues.push({ id: it.id, issue: '位置出画' });
  }
  return issues;
}

/** 这一段里的文字（时间转成段内相对时间，用于擦字和模型写字） */
export function textsInSegment(items, seg) {
  return (items || []).filter((t) => t.end > seg.start && t.start < seg.end).map((t) => ({ ...t, relStart: Math.max(0, t.start - seg.start), relEnd: Math.min(seg.duration, t.end - seg.start) }));
}

// —— 全片风格锚 ——

const HEX = /^#[0-9A-Fa-f]{6}$/;
const SIZES = ['large', 'medium', 'small'];
const ANIMS = ['none', 'pop', 'zoom', 'fade', 'slide', 'typewriter'];
const ZONES = ['top', 'middle', 'bottom'];

const DEFAULT_ANCHOR = {
  title: { color: '#FFFFFF', stroke: '#000000', bg: '', size: 'large', bold: true, anim: 'pop' },
  subtitle: { color: '#FFFFFF', stroke: '#000000', bg: '', size: 'medium', bold: true },
  emphasis: { color: '#FFE14D', stroke: '#000000', bg: '', size: 'medium', bold: true, anim: 'pop' },
  layout: { titleY: 0.1, subtitleY: 0.76, emphasisZone: 'middle', align: 'center' },
  look: { quality: '清晰实拍', color: '自然色调', lighting: '柔和自然光', composition: '竖屏居中、主体占画面一半以上', mood: '自然、清爽' },
  editing: { pace: '中', transitions: '硬切为主', note: '' },
};

const hexOf = (v, def) => (HEX.test(String(v ?? '').trim()) ? String(v).trim().toUpperCase() : def);
const numIn = (v, lo, hi, def) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : def);

function styleOf(src, def) {
  const s = src || {};
  const out = {
    color: hexOf(s.color, def.color),
    stroke: hexOf(s.stroke, def.stroke),
    bg: HEX.test(String(s.bg ?? '')) ? String(s.bg).toUpperCase() : '',
    size: SIZES.includes(s.size) ? s.size : def.size,
    bold: s.bold === false ? false : !!def.bold,
  };
  if (def.anim) out.anim = ANIMS.includes(s.anim) ? s.anim : def.anim;
  return out;
}

/**
 * 补齐全片风格锚：样式（标题/字幕/强调各一套）、排版区、整体气质。
 * 同时带上顶层 color/lighting/composition/mood（取 look 里的值，空的话用旧的 4 个词，再空就用默认），给形象预览和逐段要求兼容用。
 */
export function normalizeStyleAnchor(data, legacy = null) {
  const d = data && typeof data === 'object' ? data : {};
  const leg = legacy && typeof legacy === 'object' ? legacy : {};
  const txt = (v) => String(v ?? '').trim().slice(0, 60);
  const mixed = (k) => txt(d.look?.[k]) || txt(leg[k]) || DEFAULT_ANCHOR.look[k];
  const look = {
    quality: mixed('quality'),
    color: mixed('color'),
    lighting: mixed('lighting'),
    composition: mixed('composition'),
    mood: mixed('mood'),
  };
  const editing = {
    pace: ['快', '中', '慢'].includes(d.editing?.pace) ? d.editing.pace : DEFAULT_ANCHOR.editing.pace,
    transitions: txt(d.editing?.transitions) || DEFAULT_ANCHOR.editing.transitions,
    note: txt(d.editing?.note),
  };
  const layout = {
    titleY: numIn(d.layout?.titleY, 0.06, 0.4, DEFAULT_ANCHOR.layout.titleY),
    subtitleY: numIn(d.layout?.subtitleY, 0.62, 0.82, DEFAULT_ANCHOR.layout.subtitleY),
    emphasisZone: ZONES.includes(d.layout?.emphasisZone) ? d.layout.emphasisZone : DEFAULT_ANCHOR.layout.emphasisZone,
    align: d.layout?.align === 'left' ? 'left' : 'center',
  };
  const textStyle = {
    title: styleOf(d.textStyle?.title, DEFAULT_ANCHOR.title),
    subtitle: styleOf(d.textStyle?.subtitle, DEFAULT_ANCHOR.subtitle),
    emphasis: styleOf(d.textStyle?.emphasis, DEFAULT_ANCHOR.emphasis),
  };
  return {
    look, editing, layout, textStyle,
    color: look.color, lighting: look.lighting, composition: look.composition, mood: look.mood,
  };
}

// —— 花字统一排版（§5.2） ——

const SIZE_H = { large: 0.055, medium: 0.042, small: 0.034 };
const TOP = 0.06;       // 标题区不高于这个位置（抖音顶部有搜索/关注）
const BOTTOM = 0.70;    // 花字最低到这里，下面留给字幕
const BOX_W = 0.84;
const GAP = 0.01;

/**
 * 花字统一排版：内容按契约，样式和位置按全片风格锚（§5.2）。
 * 同类只有一种样式；都在安全区内；时间重叠的纵向不打架；输入相同输出就相同（不用随机数）。
 * 输出可直接交给 overlayEvents：{ text, start, end, box, color, stroke, bg, bold, anim }
 */
export function styledOverlays(contract, anchor) {
  const a = normalizeStyleAnchor(anchor);
  const live = (contract || []).filter((t) => t.action !== 'delete' && t.text);
  // 照原片放回去的字：位置、断行、出现时间都用原片的，只有颜色描边取全片风格锚
  const exact = live.filter((t) => t.verbatim).map((t) => {
    const st = a.textStyle[t.style === '标题' ? 'title' : t.style === '字幕' ? 'subtitle' : 'emphasis'];
    return { text: (t.lines || [t.text]).join('\n'), start: r2(t.start), end: r2(t.end), box: t.box, exact: true, color: st.color, stroke: st.stroke, bg: st.bg || '', bold: st.bold !== false };
  });
  const items = live.filter((t) => !t.verbatim && t.style !== '字幕');
  const ordered = items.map((t, i) => ({ t, i })).sort((x, y) => x.t.start - y.t.start || x.t.end - y.t.end || x.i - y.i).map((x) => x.t);
  const placed = [];
  const res = [];
  const band = [a.layout.subtitleY - 0.06, a.layout.subtitleY + 0.06];
  const timeOverlap = (p, start, end) => p.start < end - 1e-9 && p.end > start + 1e-9;
  const hits = (y, h, start, end) => placed.filter((p) => timeOverlap(p, start, end)).some((p) => p.y < y + h - 1e-9 && p.y + p.h > y + 1e-9);
  for (const t of ordered) {
    const cls = t.style === '标题' ? 'title' : 'emphasis';
    const st = a.textStyle[cls];
    let si = Math.max(0, SIZES.indexOf(st.size));
    let h = SIZE_H[SIZES[si]];
    const start = r2(t.start);
    const end = r2(Math.max(t.end, t.start + 0.6));
    const x = a.layout.align === 'center' ? r4((1 - BOX_W) / 2) : r4(Math.max(0.06, Math.min(0.94 - BOX_W, Number.isFinite(Number(t.box?.x)) ? Number(t.box.x) : 0.08)));
    const center = t.box ? Number(t.box.y) + Number(t.box.h) / 2 : 0.12;
    let y = numIn(center - h / 2, TOP, BOTTOM - h, TOP);
    // 避开字幕带
    if (y + h > band[0] && y < band[1]) { const up = band[0] - h - 0.004; y = up >= TOP ? up : Math.min(BOTTOM - h, band[1] + 0.004); }
    // 防重叠：先往下挪，挪出 0.70 改成往上挪，还不行缩一档字号；最坏情况从顶部往下扫一个空位（保证同一时间不叠字）
    for (let guard = 0; guard < 16 && hits(y, h, start, end); guard++) {
      const same = placed.filter((p) => timeOverlap(p, start, end));
      const down = Math.max(...same.map((p) => p.y + p.h)) + GAP;
      const up = Math.min(...same.map((p) => p.y)) - h - GAP;
      if (Number.isFinite(down) && down + h <= BOTTOM) { y = down; continue; }
      if (Number.isFinite(up) && up >= TOP) { y = up; continue; }
      if (si < SIZES.length - 1) { si++; h = SIZE_H[SIZES[si]]; y = numIn(y, TOP, BOTTOM - h, TOP); continue; }
      let free = null;
      for (let cand = TOP; cand + h <= BOTTOM + 1e-9; cand = r4(cand + 0.005)) if (!hits(r4(cand), h, start, end)) { free = r4(cand); break; }
      y = free != null ? free : numIn(y, TOP, BOTTOM - h, TOP);
      break;
    }
    const box = { x, y: r4(y), w: BOX_W, h: r4(h) };
    placed.push({ start, end, y: box.y, h: box.h });
    const out = { text: t.text, start, end, box, color: st.color, stroke: st.stroke, bg: st.bg || '', bold: st.bold !== false };
    if (st.anim) out.anim = st.anim;
    res.push(out);
  }
  return [...exact, ...res];
}

/** 成片字幕的位置和样式：位置取风格锚（没有就用原字幕框底边），颜色描边取风格锚的字幕一套 */
export function styledSubtitle(anchor, contract) {
  const a = normalizeStyleAnchor(anchor);
  const sub = (contract || []).find((t) => t.style === '字幕' && t.box);
  const raw = Number(anchor?.layout?.subtitleY);
  const base = Number.isFinite(raw) ? raw : sub ? Number(sub.box.y) + Number(sub.box.h) : 0.76;
  const st = a.textStyle.subtitle;
  return { y: r2(Math.max(0.62, Math.min(0.82, base))), color: st.color, stroke: st.stroke, bold: st.bold !== false };
}

/** 模型直接写字路径：给视频编辑指令补一段「在画面里写这些字」（样式按全片统一，位置大致参考原片） */
export function modelTextPrompt(segItems, { subs = [], styleRef = '' } = {}) {
  const keep = (segItems || []).filter((t) => t.action !== 'delete' && t.style !== '字幕');
  const pos = (b) => `${b.y < 0.33 ? '上方' : b.y > 0.66 ? '下方' : '中间'}${b.x + b.w / 2 < 0.4 ? '偏左' : b.x + b.w / 2 > 0.6 ? '偏右' : ''}`;
  // 2026-12-17：用客户自己口播稿的作品，字幕和花字都交给视频模型画，样式照原片（styleRef = @视频1 / 首帧）
  if (styleRef) {
    const flower = keep.map((t) => `${t.relStart.toFixed(1)}~${t.relEnd.toFixed(1)} 秒花字「${t.text}」`);
    const sub = (subs || []).filter((x) => x.text).map((x) => `${x.relStart.toFixed(1)}~${x.relEnd.toFixed(1)} 秒字幕「${x.text}」`);
    if (!flower.length && !sub.length) return `画面保持${styleRef}里的样子，只出现${styleRef}里原有位置上的字`;
    return `画面里的字幕和花字沿用${styleRef}原来的字体、颜色、描边、底框、位置和出现方式，文字内容换成：${[...flower, ...sub].join('；')}；${styleRef}里原来的字幕内容整句换掉。`;
  }
  if (!keep.length) return '画面中不要出现任何文字。';
  return `在画面里写出以下文字，全片用统一的字体样式（标题醒目、标签次之），位置大致参考原片、不遮挡人脸和产品；除此之外不要出现别的文字：${keep.map((t) => `${t.relStart.toFixed(1)}~${t.relEnd.toFixed(1)} 秒在画面${pos(t.box)}写「${t.text}」`).join('；')}。`;
}

/** 这一段时间里要说的话（按配音后的位置；时间相对这一段开头） */
export function subsInSegment(lines, seg) {
  return (lines || []).filter((l) => l.text && l.end > seg.start && l.start < seg.end)
    .map((l) => ({ text: l.text, relStart: Math.max(0, l.start - seg.start), relEnd: Math.min(seg.duration, l.end - seg.start) }));
}

export { AD_LAW_WORDS };
