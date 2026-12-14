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
      const start = Math.min(...used.map((f) => span[f][0]));
      const end = Math.max(...used.map((f) => span[f][1]));
      const box = t.box && [t.box.x, t.box.y, t.box.w, t.box.h].every((v) => Number.isFinite(Number(v))) ? { x: clamp(t.box.x), y: clamp(t.box.y), w: clamp(t.box.w), h: clamp(t.box.h) } : { x: 0.1, y: 0.06, w: 0.8, h: 0.06 };
      out.push({ id: `t${sh.index}_${k}`, shotIndex: sh.index, text: String(t.text).slice(0, 60), box, style: t.style || '其他', start: r2(start), end: r2(Math.max(end, start + 0.6)) });
    }
  }
  return out;
}
const clamp = (v) => Math.max(0, Math.min(1, Number(v)));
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
  const items = (contract || []).filter((t) => t.action !== 'delete' && t.style !== '字幕' && t.text);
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
  return res;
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
export function modelTextPrompt(segItems) {
  const keep = (segItems || []).filter((t) => t.action !== 'delete' && t.style !== '字幕');
  if (!keep.length) return '画面中不要出现任何文字。';
  const pos = (b) => `${b.y < 0.33 ? '上方' : b.y > 0.66 ? '下方' : '中间'}${b.x + b.w / 2 < 0.4 ? '偏左' : b.x + b.w / 2 > 0.6 ? '偏右' : ''}`;
  return `在画面里写出以下文字，全片用统一的字体样式（标题醒目、标签次之），位置大致参考原片、不遮挡人脸和产品；除此之外不要出现别的文字：${keep.map((t) => `${t.relStart.toFixed(1)}~${t.relEnd.toFixed(1)} 秒在画面${pos(t.box)}写「${t.text}」`).join('；')}。`;
}

export { AD_LAW_WORDS };
