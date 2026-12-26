// 口播作品（人物照原片开口说新稿子）的提示词和素材（2026-12-19，D95）
// 依据：12-19 珠宝口播第 1 段试做 v1~v5（瑶姐lucky 6% 氨甲环酸次抛 → 满钻复古珠宝套装）：
//   v2：只说新口播 + 字幕花字逐条写原文 / 时间 / 原片样式 + 产品标签整个换掉 → 字幕 20 帧零乱码、口播一字不差；
//   v4：只有照片时先出一张定妆照（模特本人 + 原片衣服 + 产品 + 新背景，原片人脸遮挡）当主参考 → 模特还原度明显提升；
//   v5：用户上传说话视频当 @视频2、视频里的声音当 @音频1 → 还原度最高。
// 这里把那几版的做法原样写成代码：每段一次视觉规划（字幕段 / 花字 / 产品怎么换）、全作品一次相近背景、
// 照片模式一次定妆照；提示词结构照 v2 / v4 / v5 的原文，不交给优化器改写。
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { extractFrame, bandSwitches, ffmpeg } from '@lj/media';
import { bareText, captionLines, splitSubtitles } from '@lj/shared';
import { talkRefOf } from './assets.js';

export const PLAN_V = 5; // 5：看这一段原片有没有展示商品（没有就不往新片里加）；字幕太长时按标点拆短（D107）
const f2 = (x) => Number(x).toFixed(2);
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const trimP = (s) => String(s || '').trim().replace(/[。；;，,.\s]+$/, '');
const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const setSb = (S, pid, path, v) => S.db.run(`UPDATE projects SET storyboard=json_set(storyboard,'${path}',json(?)) WHERE id=?`, JSON.stringify(v), pid);

/** 原片字幕所在的横条（看原视频时认出来的「字幕」文字框取中位数；没有就默认画面下方） */
export function subtitleBand(sb) {
  const boxes = (sb?.texts || []).filter((t) => t.style === '字幕' && t.box).map((t) => t.box);
  if (!boxes.length) return { y0: 0.72, y1: 0.9, guessed: true };
  const mid = (a) => a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const y = mid(boxes.map((b) => Number(b.y))), h = mid(boxes.map((b) => Number(b.h)));
  return { y0: Math.max(0, y - h * 0.6), y1: Math.min(1, y + h * 1.6), center: y + h / 2 };
}

/** 字幕段：这一段里字幕区每换一次字算一段（相对这一段开头；太短的并进前一段；最多 8 段） */
export function subtitleIntervals(switches, seg) {
  const len = Number(seg.duration ?? seg.end - seg.start);
  const cuts = [...new Set((switches || []).map((t) => Math.round((Number(t) - seg.start) * 1000) / 1000).filter((t) => t > 0.15 && t < len - 0.15))].sort((a, b) => a - b);
  const pts = [0, ...cuts, len];
  let iv = [];
  for (let i = 0; i < pts.length - 1; i++) iv.push({ from: pts[i], to: pts[i + 1] });
  // 不到 0.3 秒的并进前一段（字幕不会闪一下就换）
  iv = iv.reduce((a, x) => { if (a.length && x.to - x.from < 0.3) a.at(-1).to = x.to; else a.push({ ...x }); return a; }, []);
  while (iv.length > 8) {
    let k = 0; for (let i = 1; i < iv.length - 1; i++) if (iv[i].to - iv[i].from + iv[i + 1].to - iv[i + 1].from < iv[k].to - iv[k].from + iv[k + 1].to - iv[k + 1].from) k = i;
    iv.splice(k, 2, { from: iv[k].from, to: iv[k + 1].to });
  }
  return iv;
}

/**
 * 模型给的字幕计划核对：拼起来要和新口播一字不差、编号要在字幕段范围内且按顺序；不对就按标点兜底拆。
 * 返回 [{ from, to, text, highlight, orig, origHighlight }]（from / to 是相对这一段开头的秒数）。
 */
export function checkSubtitles(planSubs, intervals, speech, { hadSubtitles = true, titles = [] } = {}) {
  const iv = intervals || [];
  if (!iv.length || !hadSubtitles || !bareText(speech)) return { subs: [], fixed: false };
  // 新口播开头 / 结尾那几个字由标题花字显示（12-19：原片 0~0.4 秒只有标题「哈喽！」、没有字幕）——可以不出字幕
  const all = bareText(speech);
  const subsText = Array.isArray(planSubs) ? planSubs.map((x) => bareText(x.text)).join('') : '';
  const covered = (titles || []).map((t) => bareText(t)).filter(Boolean);
  const textOk = subsText === all || covered.some((t) => subsText === all.slice(t.length) && all.startsWith(t)) || covered.some((t) => subsText === all.slice(0, all.length - t.length) && all.endsWith(t));
  const ok = Array.isArray(planSubs) && planSubs.length > 0
    && planSubs.every((x, i) => Number.isInteger(Number(x.from)) && Number.isInteger(Number(x.to)) && x.from >= 1 && x.to >= x.from && x.to <= iv.length && (i === 0 || Number(x.from) > Number(planSubs[i - 1].to)) && bareText(x.text))
    && textOk;
  if (ok) {
    const subs = planSubs.map((x) => {
      const text = String(x.text).replace(/[，。！？、；,.!?;]+$/, '').trim();
      const hl = String(x.highlight || '').trim();
      return { from: iv[x.from - 1].from, to: iv[x.to - 1].to, text, highlight: hl && text.includes(hl) ? hl : '', orig: String(x.orig || ''), origHighlight: String(x.origHighlight || '') };
    });
    // 第一条字幕开头正好是标题已经显示的字（「哈喽！」标题 + 字幕「哈喽我们这套……」）：字幕里去掉，免得同一时间出两遍
    for (const t of covered) {
      const s0 = subs[0];
      if (!s0 || !bareText(s0.text).startsWith(t) || bareText(s0.text) === t) continue;
      let k = 0, n = 0; const chars = [...s0.text];
      while (k < chars.length && n < t.length) { if (bareText(chars[k])) n++; k++; }
      const rest = chars.slice(k).join('').replace(/^[，。！？、；,.!?;\s]+/, '');
      if (bareText(rest)) { s0.text = rest; if (s0.highlight && !rest.includes(s0.highlight)) s0.highlight = ''; }
      break;
    }
    return { subs, fixed: false };
  }
  // 兜底（不高亮）：字幕段的个数和按标点拆出来的差不多，就按字幕段个数拆；字幕段太少（换字没量全，12-25 国风旁白 10 句只量出 2 段，
  // 一条字幕二十几个字、两头出画）就按标点拆成短句，时间按字数摊
  const lines = captionLines(speech);
  if (lines.length > iv.length) {
    const t0 = iv[0].from, t1 = iv.at(-1).to, sum = lines.reduce((a, x) => a + bareText(x).length, 0) || 1;
    let acc = 0;
    return { fixed: true, subs: lines.map((text) => { const a = acc; acc += bareText(text).length; return { from: r3(t0 + ((t1 - t0) * a) / sum), to: r3(t0 + ((t1 - t0) * acc) / sum), text, highlight: '', orig: '', origHighlight: '' }; }) };
  }
  const parts = splitSubtitles(speech, iv.length);
  const k = parts.length;
  const out = [];
  for (let i = 0; i < k; i++) {
    const a = Math.floor((i * iv.length) / k), b = Math.floor(((i + 1) * iv.length) / k) - 1;
    out.push({ from: iv[a].from, to: iv[Math.max(a, b)].to, text: parts[i].text, highlight: '', orig: '', origHighlight: '' });
  }
  return { subs: out, fixed: true };
}

/** 这一段的规划（字幕段 / 花字 / 产品怎么换）：有缓存（新口播、产品没变就不重算） */
export async function speechSegPlan(S, ctx, p, seg, speech, dir, { product = null, mute = false } = {}) {
  const sb = S.project(p.id).storyboard || {};
  // PLAN_V：规划的规则改了就加 1（缓存的旧规划作废，重做这段时按新规则重算）
  const hash = sha(JSON.stringify([PLAN_V, speech, product?.productId || '', product?.name || '', seg.start, seg.end]));
  const cached = sb.speechSeg?.[seg.id];
  if (cached?.hash === hash) return cached;
  const src = await S.localCopy(sb.source.storageKey, dir);
  const band = subtitleBand(sb);
  let switches = [];
  try { switches = await bandSwitches(src, { y0: band.y0, y1: band.y1, start: seg.start, end: seg.end, out: join(dir, `band_${seg.idx}.gray`) }); } catch (e) { ctx.warn(`第 ${seg.idx + 1} 段字幕换字时间没量出来：${e.message}`); }
  const segTexts = (sb.texts || []).filter((t) => t.end > seg.start && t.start < seg.end);
  const hadSubtitles = !mute && segTexts.some((t) => t.style === '字幕') || switches.length > 0;
  const intervals = hadSubtitles ? subtitleIntervals(switches, seg) : [];
  // 每个字幕段中间抽一帧给模型读原字幕；再加开头 / 中间两张整体画面看标题、标签和产品
  const images = [];
  for (const [i, x] of intervals.entries()) {
    const f = await extractFrame(src, seg.start + (x.from + x.to) / 2, join(dir, `ss_${seg.idx}_${i}.jpg`), { width: 540 });
    images.push({ url: await S.dataUrlOfFile(f, { maxEdge: 720 }), label: `字幕段${i + 1}` });
  }
  for (const [k, t] of [[0, 0.15], [1, 0.5], [2, 0.85]]) {
    const f = await extractFrame(src, seg.start + Math.max(0.05, seg.duration * t), join(dir, `so_${seg.idx}_${k}.jpg`), { width: 540 });
    images.push({ url: await S.dataUrlOfFile(f, { maxEdge: 720 }), label: `整体${k + 1}` });
  }
  const shots = (sb.shots || []).filter((x) => x.end > seg.start && x.start < seg.end);
  const oldProductHint = [...new Set(shots.flatMap((x) => [x.vision?.productDesc, ...(x.vision?.subjects || []).filter((y) => !/主播|人物|女性|男性/.test(y))]).filter(Boolean))].join('；');
  const personWord = '人物';
  let data = null;
  try {
    data = await S.llm(ctx, 'speechSegPlan', { segStart: seg.start, segEnd: seg.end, speech, intervals, others: segTexts, product: product ? { name: product.name, desc: product.sellingPoints || product.immutable?.other || '' } : null, oldProductHint, personWord }, { vision: true, images, label: `第 ${seg.idx + 1} 段字幕花字` });
  } catch (e) {
    if (e?.code === 'INSUFFICIENT_CREDITS') throw e;
    ctx.warn(`第 ${seg.idx + 1} 段字幕花字没规划出来，按原样式兜底：${e.message}`);
  }
  // 原片没有字幕的字幕段（读出来是空的）不出字幕；标题花字里保留的字可以盖住新口播的开头 / 结尾
  const planSubs = (Array.isArray(data?.subtitles) ? data.subtitles : []).filter((x) => bareText(x?.text));
  const keptTitles = (Array.isArray(data?.others) ? data.others : []).filter((x) => x && x.action !== 'delete' && !/标签/.test(String(x.kind || ''))).map((x) => (x.action === 'keep' ? x.orig : x.text));
  const { subs, fixed } = checkSubtitles(planSubs, intervals, speech, { hadSubtitles, titles: keptTitles });
  if (fixed && intervals.length && !mute) ctx.warn(`第 ${seg.idx + 1} 段：模型拆的字幕和新口播对不上，改成按标点拆（${subs.length} 条，不高亮）`);
  const others = (Array.isArray(data?.others) ? data.others : []).filter((x) => x && x.orig && ['keep', 'replace', 'delete'].includes(x.action)).map((x) => ({
    orig: String(x.orig), kind: String(x.kind || '花字'), style: String(x.style || ''), where: String(x.where || ''), action: x.action,
    text: x.action === 'keep' ? String(x.orig) : String(x.text || ''),
    from: Math.max(0, Math.min(seg.duration, Number(x.from) || 0)), to: Math.max(0, Math.min(seg.duration, Number(x.to) || seg.duration)),
  }));
  const plan = {
    hash, at: Date.now(), intervals, subs, fixedSubs: fixed,
    subtitleStyle: String(data?.subtitleStyle || '白色粗体字、细黑描边'),
    highlightStyle: String(data?.highlightStyle || '亮黄色、大一号的粗体'),
    subtitlePos: String(data?.subtitlePos || (band.center ? `整行居中，在画面约 ${Math.round(band.center * 100)}% 高度处` : '整行居中，在画面下方')),
    others, stickers: String(data?.stickers || ''), oldProduct: String(data?.oldProduct || ''), show: String(data?.show || ''),
    // 原片这一段有没有在展示商品：true / false；没看成（null）照旧按「有」做，不会漏换
    productShown: typeof data?.hasProduct === 'boolean' ? data.hasProduct : null,
  };
  setSb(S, p.id, `$.speechSeg.${seg.id}`, plan);
  ctx.log(`第 ${seg.idx + 1} 段字幕花字：${subs.length} 条字幕${subs.length ? `（${subs.map((x) => `「${x.text}」`).join('')}）` : ''}，其他文字 ${others.filter((x) => x.action !== 'delete').length} 条`);
  return plan;
}

/** 相近背景的写法版本：v2 = 近似原片、只换小细节（12-20）；v3 = 同一类地方但看得出是另一处，标志物一定换，不同场景分别写（2026-12-25 用户定，D107） */
export const SCENE_V = 3;
const MAX_SCENE_FRAMES = 8;
const SCENE_EVERY = 3; // 长镜头每 3 秒看一张：叠化转场切不出镜头，只看正中会漏掉一个场景（国风那条第一个镜头里既有山也有广场）
const inflight = new Map(); // 各段同时在做：同一份背景 / 定妆照只做一次，别重复花钱
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}
/** 看哪几张画面：每个镜头正中一张（一闪而过的不看，长镜头约 3 秒一张），最多 8 张；返回 [{ t, from, to }]，首尾相接盖住全片 */
export function sceneFrames(shots = [], total = 0) {
  const list = (shots || []).map((x) => ({ from: Number(x.start), to: Number(x.end) })).filter((x) => x.to - x.from >= 0.35).sort((a, b) => a.from - b.from)
    .flatMap((x) => { const n = Math.max(1, Math.round((x.to - x.from) / SCENE_EVERY)), d = (x.to - x.from) / n; return Array.from({ length: n }, (_, i) => ({ from: x.from + d * i, to: x.from + d * (i + 1) })); });
  if (!list.length) return [{ t: Math.min(1, (total || 2) / 3), from: 0, to: total || Infinity }];
  let pick = list;
  if (list.length > MAX_SCENE_FRAMES) {
    // 镜头多：按时间均匀挑 8 个，没挑到的并给前一个
    const idx = [...new Set(Array.from({ length: MAX_SCENE_FRAMES }, (_, i) => Math.round((i * (list.length - 1)) / (MAX_SCENE_FRAMES - 1))))];
    pick = idx.map((k) => ({ ...list[k] }));
  }
  return pick.map((x, i) => ({ t: r3((x.from + x.to) / 2), from: i ? x.from : 0, to: i + 1 < pick.length ? pick[i + 1].from : total || x.to }));
}
/** 模型的分组 → [{ from, to, scene, k }]（k = 第几个场景；相邻同场景并起来）；没归组的画面跟前一张走 */
export function sceneParts(frames, scenes) {
  const list = (Array.isArray(scenes) ? scenes : []).map((x) => ({ images: (Array.isArray(x?.images) ? x.images : []).map(Number), scene: trimP(x?.scene) })).filter((x) => x.scene);
  if (!list.length) return [];
  let k = Math.max(0, list.findIndex((x) => x.images.includes(1)));
  const out = [];
  frames.forEach((f, i) => {
    const hit = list.findIndex((x) => x.images.includes(i + 1));
    if (hit >= 0) k = hit;
    const last = out.at(-1);
    if (last && last.k === k) last.to = f.to; else out.push({ from: f.from, to: f.to, scene: list[k].scene, k });
  });
  return out;
}
/** 落在这一段里的场景（时间换成相对这一段参考视频的开头；不到 0.3 秒的边角并掉） */
export function segScenes(parts = [], from = 0, to = Infinity) {
  const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : v);
  const list = (parts || []).map((x) => ({ ...x, from: r2(Math.max(from, x.from) - from), to: r2(Math.min(to, x.to) - from) })).filter((x) => x.to - x.from > 0.3);
  return list.reduce((a, x) => { if (a.length && a.at(-1).k === x.k) a.at(-1).to = x.to; else a.push({ ...x }); return a; }, []);
}
/** 全作品一次：具体写出相近背景（客户选了背景图 / 保持原背景时不用）。返回 { scene, parts }；没写出来 scene 为空 */
export function speechScene(S, ctx, p, dir) {
  return once(`scene:${p.id}`, async () => {
    const sb = S.project(p.id).storyboard || {};
    if (sb.speechScene?.scene && sb.speechScene.v === SCENE_V) return sb.speechScene; // 规则改了（SCENE_V 加 1）就重写
    let res = { scene: '', parts: [] };
    try {
      const src = await S.localCopy(sb.source.storageKey, dir);
      const frames = sceneFrames(sb.shots, sb.source.durationSec);
      const images = [];
      for (const [i, x] of frames.entries()) {
        const f = await extractFrame(src, x.t, join(dir, `scene_ref_${i}.jpg`), { width: 720 });
        images.push({ url: await S.dataUrlOfFile(f, { maxEdge: 720 }), label: `图 ${i + 1}` });
      }
      const r = await S.llm(ctx, 'speechScene', { count: images.length }, { vision: true, images, label: '相近背景' });
      const parts = sceneParts(frames, r?.scenes || (r?.scene ? [{ images: [1], scene: r.scene }] : []));
      res = { scene: parts[0]?.scene || '', parts };
    } catch (e) {
      if (e?.code === 'INSUFFICIENT_CREDITS') throw e;
      ctx.warn(`相近背景没写出来，按「同类型、氛围相近的场景」做：${e.message}`);
    }
    if (res.scene) { setSb(S, p.id, '$.speechScene', { ...res, v: SCENE_V, at: Date.now() }); ctx.log(`背景换成：${[...new Map(res.parts.map((x) => [x.k, x.scene])).values()].join('；')}`); }
    return res;
  });
}

/** 头肩照 / 脸部近照：人脸框往外扩（tight=只到下巴下面一点，不带衣服） */
async function faceCropFile(S, ctx, file, out, { tight = false } = {}) {
  try {
    const r = await S.providers.face.detect(await S.dataUrlOfFile(file), { hasFace: true });
    S.recordCost(ctx, r.cost, { kind: 'vision', note: '人脸检测（口播换人参考）', label: '换人物' });
    const f = [...(r.faces || [])].sort((a, b) => b.w * b.h - a.w * a.h)[0];
    if (!f) return null;
    const [l, t, rr, b] = tight ? [0.45, 0.45, 1.45, 1.25] : [0.1, 0.15, 1.1, 1.1];
    const x0 = Math.max(0, f.x - f.w * l), y0 = Math.max(0, f.y - f.h * t), x1 = Math.min(1, f.x + f.w * rr), y1 = Math.min(1, f.y + f.h * b);
    // 整个头（脸 + 头发）：定妆照的构图参考要把头发也挡住，只挡脸时原片那位的发型会被照抄（12-25 国风那条，模型以为人已经对了，近景没换）
    const head = { x0: Math.max(0, f.x - f.w * 0.6), y0: Math.max(0, f.y - f.h * 0.75), x1: Math.min(1, f.x + f.w * 1.6), y1: Math.min(1, f.y + f.h * 1.12) };
    return { box: { x0, y0, x1, y1 }, head, face: f };
  } catch (e) { ctx.warn(`人脸位置没认出来：${e.message}`); return null; }
}
const cropTo = (src, out, { x0, y0, x1, y1 }) => ffmpeg(['-i', src, '-vf', `crop=trunc(iw*${(x1 - x0).toFixed(4)}/2)*2:trunc(ih*${(y1 - y0).toFixed(4)}/2)*2:trunc(iw*${x0.toFixed(4)}):trunc(ih*${y0.toFixed(4)})`, '-q:v', '2', out]);

/** 原片产品的描述去掉括号里的品牌名（提示词里出现原片的品牌，模型会照抄回去） */
export const noBrand = (s) => String(s || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();
const f1 = (x) => (Math.round(Number(x) * 10) / 10).toFixed(1);
/** 定妆照提示词（与 12-19 v4 一致；voiceover = 画外旁白的作品，人物不开口、不看镜头，D107） */
export function speechAnchorPrompt({ clothes = '', product = null, scene = '', personWord = '这位模特', voiceover = false, sameNo = 0, placeNo = 0, hair = '', doing = '', retry = '' }) {
  const hairTxt = hair ? `（${trimP(hair)}）` : '';
  return [
    sameNo
      ? `图1、图2是同一位模特本人：脸型、五官、眉眼、鼻子、嘴唇以图1、图2为准，生成的必须是这个人。图${sameNo}是这个人在同一条视频的另一个镜头里：发型、发色、妆容、首饰和衣服都和图${sameNo}一模一样；图${sameNo}的姿势、朝向和景别不采用${placeNo === sameNo ? '' : '，背景也不采用'}。`
      : `图1、图2是同一位模特本人：脸型、五官、眉眼、鼻子、嘴唇、发型和发色${hairTxt}以图1、图2为准，生成的必须是这个人。`,
    `图3是要照着拍的画面：构图、景别、人物在画面里的位置和大小、身体朝向、姿势、手的位置，以及衣服${clothes ? `（${clothes}）` : ''}都照图3；图3里人物的头被灰块挡住了，脸和头发按${sameNo ? `图${sameNo}` : '图1、图2'}画，头的朝向顺着图3的身体和脖子。${doing ? `图3这一刻的动作：${trimP(doing)}。` : ''}`,
    product?.name
      ? `把图3里的人换成${personWord}，图3里人物手里或身上的${noBrand(product.oldProduct) || '原来的产品'}换成图4里的${product.name}，${product.show || '按这件产品平常的用法拿着或戴着'}，款式和细节以图4为准。`
      : `把图3里的人换成${personWord}，手里拿的东西照图3。`,
    `背景：${scene || '和图3同类型、氛围相近的场景'}。${placeNo ? `图${placeNo}拍的就是这个地方：地面、建筑、树木、陈设的样子和颜色都和图${placeNo}是同一处，只是机位和景别换成图3的；图3自己的背景不采用。` : scene ? '图3自己的背景不采用。' : ''}`,
    voiceover ? '嘴唇自然闭合，神态平静，眼睛睁着还是闭着、看哪里都跟着上面写的动作来，不看镜头。写实照片，自然光，竖版 9:16。' : '表情自然、看着镜头。写实照片，手机前置摄像头质感，自然光，竖版 9:16。',
    retry ? `特别注意：${retry}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * 按镜头分段的作品（画外旁白）每一段的定妆照怎么安排（D107）：
 *   - 每段每个场景一张，照自己那个镜头的画面拍；
 *   - base：先出人最清楚的那张（看得到脸的近景优先），后面的人、发型、衣服都跟它；
 *   - 同一个地方拍了好几段的，后面几张的背景跟第一张（同一个 k）。
 * rows：按顺序的各段 { id, start, end, ref_start, ref_end }。返回 { list:[{ seg, k, scene, at }], base }。
 */
export function anchorPlan(sb, rows = [], fallbackScene = '') {
  const parts = sb?.speechScene?.parts || [];
  const list = rows.filter((r) => r.kind !== 'tail').flatMap((r) => {
    const from = Number(r.ref_start ?? r.start), to = Number(r.ref_end ?? r.end);
    const own = segScenes(parts, from, to);
    const uniq = own.length ? [...new Map([...own].sort((a, b) => (b.to - b.from) - (a.to - a.from)).map((x) => [x.k, x]).reverse()).values()].sort((a, b) => a.from - b.from).slice(0, 3) : [{ from: 0, to: to - from, scene: fallbackScene, k: 0 }];
    return uniq.map((x) => ({ seg: r.id, k: x.k, scene: x.scene, at: r3(from + (x.from + x.to) / 2) }));
  });
  const shotAt = (t) => (sb?.shots || []).find((x) => t >= Number(x.start) && t < Number(x.end));
  const score = (x) => { const v = shotAt(x.at)?.vision || {}; return (v.faceVisible === true ? 4 : 0) + (/近|特写/.test(`${v.scale || ''}`) ? 2 : /中/.test(`${v.scale || ''}`) ? 1 : 0); };
  const base = list.reduce((m, x) => (!m || score(x) > score(m) ? x : m), null);
  return { list, base };
}

/**
 * 换人物的参考（口播作品）：
 *   - 有说话视频：mode='talk'，videos=[说话视频 5 秒]，voiceUrl=视频里的声音（客户没选配音时当音色参考）；
 *   - 只有照片：mode='anchor'，images=[定妆照, 脸部近照]（定妆照全作品一张，缓存）；
 *   - 没指定人物：mode='none'。
 */
export async function speechPersonRefs(S, ctx, p, seg, dir, { product = null, plan = null, scene = '', scenes = [], voiceover = false, shotwise = false } = {}) {
  const pr = p.person?.portraitId ? S.db.get('SELECT * FROM portraits WHERE id=?', p.person.portraitId) : null;
  if (!pr) return { mode: 'none', images: [], videos: [], voiceUrl: null };
  const talk = await talkRefOf(S, pr).catch(() => null);
  if (talk?.clipKey) return { mode: 'talk', images: [], videos: [{ url: await S.modelUrl(talk.clipKey), label: '说话视频' }], voiceUrl: talk.voiceKey ? await S.modelUrl(talk.voiceKey) : null, portraitId: pr.id };
  const photos = JSON.parse(pr.asset_ids || '[]');
  if (!photos.length) return { mode: 'none', images: [], videos: [], voiceUrl: null };
  // 这一段里有几个场景就出几张定妆照（最多 3 张，D107）：只有一张时，后面几个镜头的背景没有图可照，会退回原片的样子
  const list = scenes.length ? [...new Map(scenes.map((x) => [x.k, x])).values()].slice(0, 3) : [{ k: 0, scene }];
  // 先出第 1 张，后面几张照着它出：各出各的时，同一个人一张扎头发、一张披着卷发（12-25 国风那条）
  if (shotwise) {
    const rows = S.db.all('SELECT id, start, end, ref_start, ref_end, kind FROM segments WHERE project_id=? ORDER BY idx', p.id);
    const { list: all, base } = anchorPlan(S.project(p.id).storyboard, rows, scene);
    const make = async (x) => {
      const same = x === base ? null : await make(base);
      const owner = base.k === x.k ? base : all.find((y) => y.k === x.k);
      const place = x === base || owner === x ? null : owner === base ? same : await make(owner);
      return speechAnchor(S, ctx, p, seg, dir, { pr, photos, product, plan, scene: x.scene, at: x.at, voiceover, same, place });
    };
    const own = all.filter((x) => x.seg === seg.id);
    const made = [];
    for (const x of own) made.push({ k: x.k, a: await make(x) });
    return await refsOfAnchors(S, pr, made.filter((x) => x.a));
  }
  const many = scenes.length > 0 && (S.project(p.id).storyboard?.speechScene?.parts || []).length > 1;
  const one = (x, same = null) => speechAnchor(S, ctx, p, seg, dir, { pr, photos, product, plan, scene: x.scene, part: many ? x.k : null, voiceover, same });
  const a0 = await one(list[0]);
  const anchors = [a0, ...await Promise.all(list.slice(1).map((x) => one(x, a0)))];
  return await refsOfAnchors(S, pr, list.map((x, i) => ({ k: x.k, a: anchors[i] })).filter((x) => x.a));
}
/** 定妆照 → 发给视频模型的参考图：@图片1 定妆照、@图片2 脸部近照、后面是另外几个场景的 */
async function refsOfAnchors(S, pr, ok) {
  if (!ok.length) return { mode: 'none', images: [], videos: [], voiceUrl: null };
  const [first, ...more] = ok;
  const images = [{ url: await S.modelUrl(first.a.key), label: '定妆照' }];
  if (first.a.faceKey) images.push({ url: await S.modelUrl(first.a.faceKey), label: '脸部近照' });
  const at = { [first.k]: 0 }; // 第几个场景 → 用第几张图
  for (const x of more) { at[x.k] = images.length; images.push({ url: await S.modelUrl(x.a.key), label: '定妆照（另一个场景）' }); }
  return { mode: 'anchor', images, sceneImage: at, videos: [], voiceUrl: null, portraitId: pr.id };
}
/** 镜头描述里只留人物在做什么：转场、特效、镜头运动、背景这些写进去，出图模型会照着画（12-25：写了「叠化」就画出一个半透明的重影） */
export function doingOf(action) {
  return String(action || '').replace(/[（(][^）)]*[）)]/g, '').split(/[，。；、,;]/).map((x) => x.trim())
    .filter((x) => x && !/叠|过渡|转场|切换|重影|曝光|半透明|特效|渐|随后|尾帧|首帧|画面|镜头|背景|模糊|虚化/.test(x)).join('，').slice(0, 80);
}
/** 人物资料里写的发型（拍照时识别好的） */
export function hairOf(pr) {
  try { const d = JSON.parse(pr?.description || '{}'); return String(d.hair || '').slice(0, 40); } catch (_) { return String(pr?.description || '').match(/[^，。；,;]*(?:发|辫)[^，。；,;]*/)?.[0]?.slice(0, 40) || ''; }
}
/** 核对定妆照：是不是模特本人、发型有没有抄原片那位、背景有没有换。返回没过的原因（空 = 过了 / 没核对成） */
async function checkAnchor(S, ctx, { model, orig, made, same, dir, scene = '' }) {
  const sceneChange = !!scene;
  try {
    const images = [];
    for (const [i, f] of model.slice(0, 2).entries()) images.push({ url: await S.dataUrlOfFile(f, { maxEdge: 768 }), label: `模特照片${i + 1}` });
    if (same) images.push({ url: await S.dataUrlOfKey(same, dir, { maxEdge: 768 }), label: '同一条视频里这位模特的样子' });
    images.push({ url: await S.dataUrlOfFile(orig, { maxEdge: 768 }), label: '原视频的画面' }, { url: await S.dataUrlOfFile(made, { maxEdge: 1024 }), label: '新照片' });
    const r = await S.llm(ctx, 'anchorCheck', { hasSame: !!same, sceneChange, scene }, { vision: true, images, label: '核对定妆照' });
    return anchorProblems(r, { hasSame: !!same, sceneChange });
  } catch (e) {
    if (e?.code === 'INSUFFICIENT_CREDITS') throw e;
    ctx.warn(`定妆照没核对成（照旧往下做）：${e.message}`);
    return [];
  }
}
export function anchorProblems(r, { hasSame = false, sceneChange = false } = {}) {
  const out = [];
  if (r?.person === 'original') out.push('脸要换成图1、图2的模特，不能是图3原来的人');
  if (r?.hair === 'original') out.push(hasSame ? '发型和发色要和另一个镜头里的这位模特一样，不能用图3原来那个人的发型' : '发型和发色要用图1、图2模特自己的，不能用图3原来那个人的发型');
  if (sceneChange && r?.scene === 'original') out.push('背景要换成上面写的新背景，不能留着图3原来的背景');
  if (r?.broken === true) out.push('画面里从头到尾只有一个实实在在的人，手、脸和身体自然完整');
  return out;
}

/** 定妆照照哪一帧拍：只有一个场景照旧用第一段 1 秒左右；好几个场景的，取这个场景里看得到脸、最长的那个镜头的正中 */
export function anchorTime(sb, seg, part) {
  if (part == null) return Math.min(1, Math.max(0.1, seg.duration / 4)) + (seg.idx === 0 ? 0 : seg.start);
  const rs = (sb?.speechScene?.parts || []).filter((x) => x.k === part);
  // 叠化换场景时镜头切换认不出来，一个镜头会跨两个场景：只取落在这个场景里的那一截，不然会照着别的场景 / 刚换过来的远景出图（12-25 国风那条）
  const shots = (sb?.shots || []).flatMap((x) => rs.map((r) => ({ a: Math.max(Number(x.start), r.from), b: Math.min(Number(x.end), r.to), face: x.vision?.faceVisible === true }))).filter((x) => x.b - x.a > 0.3);
  const best = shots.sort((x, y) => Number(y.face) - Number(x.face) || (y.b - y.a) - (x.b - x.a))[0];
  if (best) return r3((best.a + best.b) / 2);
  return rs.length ? r3((rs[0].from + rs[0].to) / 2) : 0.5;
}

/** 定妆照（照片模式，每个场景一张、全作品共用）：模特本人 + 原片衣服 + 产品 + 新背景，构图照原片第一段（原片人脸遮挡） */
async function speechAnchor(S, ctx, p, seg, dir, opts) {
  const { pr, photos, product, scene, part = null, voiceover = false, same = null, at = null, place = null } = opts;
  const hash = sha(JSON.stringify([pr.id, photos.slice(0, 2), product?.productId || '', scene, ...(part != null || voiceover ? [part, voiceover] : []), ...(same?.key ? [same.key] : []), ...(at != null ? ['shot', at, place?.key || ''] : [])]));
  return once(`anchor:${p.id}:${hash}`, () => makeAnchor(S, ctx, p, seg, dir, { ...opts, hash }));
}
async function makeAnchor(S, ctx, p, seg, dir, { pr, photos, product, plan, scene, part = null, voiceover = false, same = null, at: atOpt = null, place = null, hash }) {
  const sb = S.project(p.id).storyboard || {};
  if (sb.speechAnchor?.hash === hash && sb.speechAnchor.key) return sb.speechAnchor; // 以前只存一张的作品
  if (sb.speechAnchors?.[`a${hash}`]?.key) return sb.speechAnchors[`a${hash}`];
  const prefix = `${S.keyPrefix(p.account_id, p.id)}/speech`;
  try {
    // 1) 模特两张脸部近照（不带衣服）
    const faces = [];
    for (const [i, aid] of photos.slice(0, 2).entries()) {
      const f = await S.localCopy(S.asset(aid).storage_key, dir);
      const c = await faceCropFile(S, ctx, f, null, { tight: true });
      const out = join(dir, `anchor_face_${hash}_${i}.jpg`);
      if (c) { await cropTo(f, out, c.box); faces.push(out); } else faces.push(f);
    }
    // 2) 原片的构图参考：第一段 1 秒左右的画面，人脸涂成灰块
    const src = await S.localCopy(sb.source.storageKey, dir);
    const at = atOpt ?? anchorTime(sb, seg, part);
    const raw = await extractFrame(src, at, join(dir, `anchor_comp_raw_${hash}.jpg`), { width: 1080 });
    const fc = await faceCropFile(S, ctx, raw, null);
    const comp = join(dir, `anchor_comp_${hash}.jpg`);
    if (fc) await ffmpeg(['-i', raw, '-vf', `drawbox=x=iw*${fc.head.x0.toFixed(4)}:y=ih*${fc.head.y0.toFixed(4)}:w=iw*${(fc.head.x1 - fc.head.x0).toFixed(4)}:h=ih*${(fc.head.y1 - fc.head.y0).toFixed(4)}:color=gray:t=fill`, '-q:v', '2', comp]);
    // 3) 产品图（第一张）
    const imgs = [await S.dataUrlOfFile(faces[0]), await S.dataUrlOfFile(faces[1] || faces[0]), await S.dataUrlOfFile(fc ? comp : raw)];
    const prodKey = product?.assetIds?.[0] ? S.asset(product.assetIds[0], p.account_id).storage_key : null;
    if (prodKey) imgs.push(await S.dataUrlOfKey(prodKey, dir, { maxEdge: 1024 }));
    let sameNo = 0, placeNo = 0;
    if (same?.key) { imgs.push(await S.dataUrlOfKey(same.key, dir, { maxEdge: 1536 })); sameNo = imgs.length; }
    if (place?.key) { if (place.key === same?.key) placeNo = sameNo; else { imgs.push(await S.dataUrlOfKey(place.key, dir, { maxEdge: 1536 })); placeNo = imgs.length; } }
    const shot = (sb.shots || []).find((x) => at >= x.start && at < x.end) || (sb.shots || []).find((x) => x.end > seg.start && x.start < seg.end);
    const args = { clothes: shot?.vision?.outfit || '', product: prodKey && product ? { name: product.name, oldProduct: plan?.oldProduct || '', show: '' } : null, scene, voiceover, sameNo, placeNo, hair: hairOf(pr), doing: voiceover ? doingOf(shot?.vision?.action) : '' };
    // 出视频前先核对定妆照（D107）：定妆照没换对，后面十几块钱的视频一定跟着错。没过就带着原因重出一次
    let r = null, prompt = '', bad = [];
    for (let i = 0; i < 2; i++) {
      prompt = speechAnchorPrompt({ ...args, retry: bad.join('；') });
      r = await S.providers.image.edit({ prompt, images: imgs, size: '1440x2560' });
      S.recordCost(ctx, r.cost, { kind: 'image', note: `定妆照（口播换人物）${i ? '重出' : ''}`, label: '换人物' });
      const shotFile = join(dir, `anchor_try_${hash}_${i}.jpg`);
      (await import('node:fs')).writeFileSync(shotFile, r.buffer);
      bad = await checkAnchor(S, ctx, { model: faces, orig: raw, made: shotFile, same: same?.key || null, dir, scene });
      if (!bad.length) break;
      ctx.log(`定妆照核对没过（${bad.join('；')}）${i ? '' : '，重出一张'}`);
    }
    if (bad.length) ctx.warn(`定妆照出了两次还是不太对：${bad.join('；')}`);
    const key = `${prefix}/anchor_${hash}.jpg`;
    const file = join(dir, `anchor_${hash}.jpg`);
    (await import('node:fs')).writeFileSync(file, r.buffer);
    await S.putFile(key, file);
    const faceKey = `${prefix}/anchor_face_${hash}.jpg`;
    await S.putFile(faceKey, faces[0]);
    const v = { hash, key, faceKey, prompt, ...(bad.length ? { bad } : {}), at: Date.now() };
    S.db.run("UPDATE projects SET storyboard=json_set(storyboard,'$.speechAnchors',json(coalesce(json_extract(storyboard,'$.speechAnchors'),'{}'))) WHERE id=?", p.id);
    setSb(S, p.id, `$.speechAnchors.a${hash}`, v);
    ctx.log('定妆照好了：模特本人、原片的衣服、新背景，构图照原片');
    return v;
  } catch (e) {
    if (e?.code === 'INSUFFICIENT_CREDITS') throw e;
    ctx.warn(`定妆照没出来，直接用模特照片：${e.message}`);
    return null;
  }
}

/**
 * 口播作品的视频提示词（照 12-19 v2 / v4 / v5 原文的结构）。
 * person.mode：talk（@视频2 说话视频）/ anchor（@图片1 定妆照 + @图片2 脸部近照）/ none（保留原片人物）。
 * voiceover：画外旁白——人物全程不开口，声音是旁白（D107）。
 * scenes：[{ from, to（@视频1 里的秒数）, scene, label（这个场景照哪张图，可空） }]，两个以上才分开写。
 * labels：{ products:['@图片3','@图片4'], scene:'@图片5' }（和实际发出去的图片顺序一致）。
 */
export function speechPrompt({ text, voiceRef = '', person = { mode: 'none' }, product = null, plan = {}, scene = '', sceneLabel = '', sceneMode = 'similar', productLabels = [], personWord = '人物', genSec = 0, refSec = 0, plain = false, times = [], voiceover = false, scenes = [] }) {
  const V = '@视频1';
  const L = [];
  const mute = voiceover && !String(text || '').trim(); // 旁白由系统另配，这一段只要画面
  if (mute) L.push(`参考${V}，照着它的动作、神态、镜头运动和节奏重拍一遍，换成新的人物和新的背景。`);
  else L.push(`参考${V}，保持人物的动作和神态，将${voiceover ? '画外旁白' : '口播稿'}改成："${text}"${voiceRef ? `，${voiceover ? '旁白' : '人物'}音色参考${voiceRef}` : ''}${plain ? '。' : '，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。'}`);
  if (person.mode === 'talk') L.push(`人物：把${V}中的人物换成@视频2里的这个人：脸型、五官、眉眼、鼻子、嘴唇、发型、发色和穿着都以@视频2为准；${V}里人物的长相一律不采用，只采用${V}的动作、表情变化和镜头；@视频2只用来定这个人长什么样、穿什么，@视频2的背景、机位和动作都不采用，@视频2衣服上的徽章和文字不采用。`);
  else if (person.mode === 'anchor') L.push(`人物：把${V}中的人物换成@图片1里的这个人：脸型、五官、眉眼、鼻子、嘴唇、发型、发色、妆容和穿着都以@图片1为准，@图片2是这个人的脸部近照；${V}里人物的长相一律不采用，只采用${V}的动作、表情变化和镜头。${[...new Set(scenes.map((x) => x.label).filter((x) => x && x !== '@图片1'))].map((x) => `${x}是同一个人在另一个场景里的样子。`).join('')}`);
  // 12-19 珠宝口播第 3 版：只写「应该怎样」（手是谁的手、节奏跟配音），不点名原片里要去掉的东西——点名反而被保留
  if (person.mode === 'talk') L.push('手：两只手都是@视频2里这个人自己的手。');
  else if (person.mode === 'anchor') L.push('手：两只手都是@图片1里这个人自己的手。');
  // 每句几秒到几秒说（D99，12-20 线上：只写「开口时间跟 @音频1 一致」不够——产品特写那几秒模型乱说一串、有一句说了两遍）。
  // 时间和 @音频1 同一个起点（参考音频从这段第一句开口切起）；看不到人物的产品特写照样按时间说（画外音）
  const at = times.map((t) => `${f1(t.from)}~${f1(t.to)}秒${voiceover ? '念' : '说'}「${t.text}」`).join('；');
  // 画外旁白（D107）：12-25 国风那条按「对着镜头说」写，结尾抬头看镜头笑了一下。人物的嘴、神态、结尾都只跟原片走
  if (mute) L.push(`神态：人物从头到尾不说话，嘴唇自然闭合，眼神、表情和动作一直照${V}，最后一秒也停在${V}结尾的姿态和视线上。`);
  else if (voiceover) L.push(`旁白：上面这段话是画外音，由旁白念出来，画面里的人物只有动作和神态：嘴唇从头到尾自然闭合，眼神、表情和动作一直照${V}，最后一秒也停在${V}结尾的姿态和视线上。旁白全程只念上面这段新文案，一个字不多、一个字不少，每句只念一遍，不念${V}里原来的话${times.length ? `；按这个时间念${voiceRef ? `（和${voiceRef}同步，从第 0 秒开始）` : ''}：${at}` : ''}；念完之后没有人声，画面照${V}自然收住。${voiceRef ? `旁白的音色参考${voiceRef}。` : `旁白的声音和语气照${V}里的旁白。`}`);
  else if (times.length) L.push(`口播：全程只说上面这段新口播，一个字不多、一个字不少，每句只说一遍，不说${V}里原来的话；按这个时间说${voiceRef ? `（和${voiceRef}同步，从第 0 秒开口）` : ''}：${at}；画面是产品特写、看不到人物的时候，声音照样按这个时间说（画外音），不说别的话；说完后看着镜头微笑，不再说话。${voiceRef ? `声音的音色参考${voiceRef}。` : `声音照${V}里的人。`}`);
  else L.push(`口播：全程只说上面这句新口播，一个字不多、一个字不少，不说${V}里原来的话；${voiceRef ? `每句话开口的时间、语速和停顿跟${voiceRef}一致；` : ''}说完后看着镜头微笑，不再说话。${voiceRef ? `声音的音色参考${voiceRef}。` : `声音照${V}里的人。`}`);
  if (!mute && refSec > 0 && genSec > refSec + 1) L.push(`时长：成片约 ${Math.round(genSec)} 秒，比${V}长；按${V}的先后顺序把动作和镜头做完，节奏跟着口播放慢一点，不要从头重复${V}的画面。`);
  if (product?.name && productLabels.length) {
    const P = productLabels.join('、');
    const old = noBrand(plan.oldProduct) || '原来的产品';
    const show = plan.show || `展示角度和手持、穿戴方式跟随${V}`;
    L.push(`产品：把${V}中人物手里的${old}换成${P}中的${product.name}${product.parts ? `（${product.parts}）` : ''}，款式、颜色、材质和细节以${P}为准${person.mode === 'anchor' ? '，和@图片1里的一样' : ''}；${show.replace(/[。；]+$/, '')}。`);
  }
  const subs = plan.subs || [];
  const others = (plan.others || []).filter((x) => x.action !== 'delete' && String(x.text || '').trim());
  // 无字版（D98，12-20 用户定）：字由系统照原片加，模型只管人、产品、口播（12-20 试做：这样口播一字不差、画面最顺）
  if (plain) L.push(`画面：这是一条干净的原始素材，画面里只有人物、手里的${product?.name && productLabels.length ? '产品' : '东西'}和背景，后期的字幕、花字、标签、箭头、贴纸和彩带特效都不加（这些后面另外加）；${V}里要是有局部模糊的小块，按周围的画面自然补全，整个画面从上到下都清楚。`);
  else if (subs.length || others.length || plan.stickers) {
    L.push(`字幕和花字：${V}原来的字幕和花字一条都不保留，只出下面这几条，每条逐字照写，不能错字、缺字、多字或乱码；样式、字体、字号、颜色、描边、位置和出现方式都和${V}一模一样：`);
    const items = [];
    const otherLine = (o) => `${f2(o.from)}~${f2(o.to)}秒：${o.kind}「${o.text}」，${o.action === 'keep' ? `和${V}里「${o.orig}」一样` : `样式和${V}里${o.where ? `${o.where}那条` : '这个位置的'}${o.kind}一样`}——${o.style}${o.where ? `，在${o.where}` : ''}。`;
    for (const o of others.filter((x) => !/标签/.test(x.kind) && x.from < 0.6)) items.push(otherLine(o));
    subs.forEach((x, i) => {
      // 不引用原字幕里的高亮词（12-19 线上：写了「和@视频1里「5%氨甲环酸」的高亮样式一样」，模型把字幕后半句画成了原片的「5%氨甲环酸」）
      const hl = x.highlight ? `，其中「${x.highlight}」用${plan.highlightStyle}高亮，和${V}里字幕高亮词的样式一样；其余字是${plan.subtitleStyle}` : `，${plan.subtitleStyle}，不高亮`;
      items.push(`${f2(x.from)}~${f2(x.to)}秒：字幕「${x.text}」${hl}${i === 0 ? `，${plan.subtitlePos}（和${V}的字幕同一位置）` : '，位置同上'}。`);
    });
    for (const o of others.filter((x) => !/标签/.test(x.kind) && x.from >= 0.6)) items.push(otherLine(o));
    // 产品标签按位置指代、不写原文（原片的品牌名 / 产品名写进提示词，模型会照抄回去）
    for (const o of others.filter((x) => /标签/.test(x.kind))) items.push(`产品标签：${V}里${o.where ? `${o.where}的那块` : '产品旁边那块'}产品标签整个换掉，原来的品牌名、原产品名和小产品图标都不要，只留一行「${o.text}」，用${V}里这块标签上产品名那一行的字样式，放在${product?.name ? '新产品' : '原来的位置'}旁边，出现的时间和${V}的标签一样。`);
    if (plan.stickers) items.push(`${plan.stickers.replace(/[。；]+$/, '')}。`);
    items.forEach((x, i) => L.push(`${i + 1}. ${x}`));
    L.push('画面里只出现上面这些字。');
  }
  if (scenes.length > 1 && !sceneLabel && sceneMode === 'similar') L.push(`背景：${scenes.length} 个场景各有各的新背景，按${V}的时间分开做——${scenes.map((x) => `${V}第 ${f1(x.from)}~${f1(x.to)} 秒的镜头，背景${x.label ? `照${x.label}里的场景：` : '是'}${trimP(x.scene)}`).join('；')}。画面里显眼的东西以这里写的和参考图为准；明暗、色调、机位、景别和光线方向照${V}，镜头之间的转场照${V}。`);
  else if (person.mode === 'anchor') L.push(`背景：照@图片1里的场景${scene ? `——${trimP(scene)}` : ''}；整体明暗和色调和${V}接近，画面里显眼的东西以@图片1为准，机位、景别和光线方向照${V}。`);
  else if (sceneLabel) L.push(`背景：把${V}的背景换成${sceneLabel}中的场景：空间、陈设和色调以${sceneLabel}为准，人物站位、机位和光线方向跟随${V}。`);
  else if (sceneMode === 'similar') L.push(`背景：换成和${V}近似的场景${scene ? `——${trimP(scene)}` : ''}；空间纵深、主色调、明暗、灯光和背景虚化程度跟${V}接近，画面里显眼的东西以这里写的为准，看得出是另一个地方；机位、景别和光线方向照${V}。`);
  return L.join('\n');
}
