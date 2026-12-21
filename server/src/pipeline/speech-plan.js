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
import { bareText, splitSubtitles } from '@lj/shared';
import { talkRefOf } from './assets.js';

export const PLAN_V = 4;
const f2 = (x) => Number(x).toFixed(2);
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
  // 兜底：按字幕段个数拆新口播（不高亮）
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
export async function speechSegPlan(S, ctx, p, seg, speech, dir, { product = null } = {}) {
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
  const hadSubtitles = segTexts.some((t) => t.style === '字幕') || switches.length > 0;
  const intervals = hadSubtitles ? subtitleIntervals(switches, seg) : [];
  // 每个字幕段中间抽一帧给模型读原字幕；再加开头 / 中间两张整体画面看标题、标签和产品
  const images = [];
  for (const [i, x] of intervals.entries()) {
    const f = await extractFrame(src, seg.start + (x.from + x.to) / 2, join(dir, `ss_${seg.idx}_${i}.jpg`), { width: 540 });
    images.push({ url: await S.dataUrlOfFile(f, { maxEdge: 720 }), label: `字幕段${i + 1}` });
  }
  for (const [k, t] of [[0, 0.15], [1, 0.5]]) {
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
  if (fixed && intervals.length) ctx.warn(`第 ${seg.idx + 1} 段：模型拆的字幕和新口播对不上，改成按标点拆（${subs.length} 条，不高亮）`);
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
  };
  setSb(S, p.id, `$.speechSeg.${seg.id}`, plan);
  ctx.log(`第 ${seg.idx + 1} 段字幕花字：${subs.length} 条字幕${subs.length ? `（${subs.map((x) => `「${x.text}」`).join('')}）` : ''}，其他文字 ${others.filter((x) => x.action !== 'delete').length} 条`);
  return plan;
}

/** 相近背景的写法版本：v2 = 近似原片（保留布局、墙面、灯光，只换小细节；2026-12-20 用户定） */
export const SCENE_V = 2;
/** 全作品一次：具体写出相近背景（客户选了背景图 / 保持原背景时不用） */
export async function speechScene(S, ctx, p, dir) {
  const sb = S.project(p.id).storyboard || {};
  if (sb.speechScene?.scene && sb.speechScene.v === SCENE_V) return sb.speechScene.scene; // 规则改了（SCENE_V 加 1）就重写
  let scene = '';
  try {
    const src = await S.localCopy(sb.source.storageKey, dir);
    const f = await extractFrame(src, Math.min(1, (sb.source.durationSec || 2) / 3), join(dir, 'scene_ref.jpg'), { width: 720 });
    const r = await S.llm(ctx, 'speechScene', {}, { vision: true, images: [{ url: await S.dataUrlOfFile(f, { maxEdge: 720 }), label: '原视频画面' }], label: '相近背景' });
    scene = String(r?.scene || '').trim();
  } catch (e) {
    if (e?.code === 'INSUFFICIENT_CREDITS') throw e;
    ctx.warn(`相近背景没写出来，按「同类型、氛围相近的场景」做：${e.message}`);
  }
  if (scene) { setSb(S, p.id, '$.speechScene', { scene, v: SCENE_V, at: Date.now() }); ctx.log(`背景换成：${scene}`); }
  return scene;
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
    return { box: { x0, y0, x1, y1 }, face: f };
  } catch (e) { ctx.warn(`人脸位置没认出来：${e.message}`); return null; }
}
const cropTo = (src, out, { x0, y0, x1, y1 }) => ffmpeg(['-i', src, '-vf', `crop=trunc(iw*${(x1 - x0).toFixed(4)}/2)*2:trunc(ih*${(y1 - y0).toFixed(4)}/2)*2:trunc(iw*${x0.toFixed(4)}):trunc(ih*${y0.toFixed(4)})`, '-q:v', '2', out]);

/** 原片产品的描述去掉括号里的品牌名（提示词里出现原片的品牌，模型会照抄回去） */
export const noBrand = (s) => String(s || '').replace(/[（(][^）)]*[）)]/g, '').replace(/\s+/g, ' ').trim();
const f1 = (x) => (Math.round(Number(x) * 10) / 10).toFixed(1);
/** 定妆照提示词（与 12-19 v4 一致） */
export function speechAnchorPrompt({ clothes = '', product = null, scene = '', personWord = '这位模特' }) {
  return [
    '图1、图2是同一位模特本人：脸型、五官、眉眼、鼻子、嘴唇、发型和发色以图1、图2为准，生成的必须是这个人。',
    `图3是要照着拍的画面：构图、景别、人物在画面里的位置和大小、身体朝向、姿势、手的位置，以及衣服${clothes ? `（${clothes}）` : ''}都照图3；图3里被灰块挡住的脸不采用。`,
    product?.name
      ? `把图3里的人换成${personWord}，图3里人物手里或身上的${noBrand(product.oldProduct) || '原来的产品'}换成图4里的${product.name}，${product.show || '按这件产品平常的用法拿着或戴着'}，款式和细节以图4为准。`
      : `把图3里的人换成${personWord}，手里拿的东西照图3。`,
    `背景：${scene || '和图3同类型、氛围相近的场景'}。`,
    '表情自然、看着镜头。写实照片，手机前置摄像头质感，自然光，竖版 9:16。',
  ].join('\n');
}

/**
 * 换人物的参考（口播作品）：
 *   - 有说话视频：mode='talk'，videos=[说话视频 5 秒]，voiceUrl=视频里的声音（客户没选配音时当音色参考）；
 *   - 只有照片：mode='anchor'，images=[定妆照, 脸部近照]（定妆照全作品一张，缓存）；
 *   - 没指定人物：mode='none'。
 */
export async function speechPersonRefs(S, ctx, p, seg, dir, { product = null, plan = null, scene = '' } = {}) {
  const pr = p.person?.portraitId ? S.db.get('SELECT * FROM portraits WHERE id=?', p.person.portraitId) : null;
  if (!pr) return { mode: 'none', images: [], videos: [], voiceUrl: null };
  const talk = await talkRefOf(S, pr).catch(() => null);
  if (talk?.clipKey) return { mode: 'talk', images: [], videos: [{ url: await S.modelUrl(talk.clipKey), label: '说话视频' }], voiceUrl: talk.voiceKey ? await S.modelUrl(talk.voiceKey) : null, portraitId: pr.id };
  const photos = JSON.parse(pr.asset_ids || '[]');
  if (!photos.length) return { mode: 'none', images: [], videos: [], voiceUrl: null };
  const anchor = await speechAnchor(S, ctx, p, seg, dir, { pr, photos, product, plan, scene });
  if (!anchor) return { mode: 'none', images: [], videos: [], voiceUrl: null };
  return { mode: 'anchor', images: [{ url: await S.modelUrl(anchor.key), label: '定妆照' }, ...(anchor.faceKey ? [{ url: await S.modelUrl(anchor.faceKey), label: '脸部近照' }] : [])], videos: [], voiceUrl: null, portraitId: pr.id };
}

/** 定妆照（照片模式，全作品一张）：模特本人 + 原片衣服 + 产品 + 新背景，构图照原片第一段（原片人脸遮挡） */
async function speechAnchor(S, ctx, p, seg, dir, { pr, photos, product, plan, scene }) {
  const sb = S.project(p.id).storyboard || {};
  const hash = sha(JSON.stringify([pr.id, photos.slice(0, 2), product?.productId || '', scene]));
  if (sb.speechAnchor?.hash === hash && sb.speechAnchor.key) return sb.speechAnchor;
  const prefix = `${S.keyPrefix(p.account_id, p.id)}/speech`;
  try {
    // 1) 模特两张脸部近照（不带衣服）
    const faces = [];
    for (const [i, aid] of photos.slice(0, 2).entries()) {
      const f = await S.localCopy(S.asset(aid).storage_key, dir);
      const c = await faceCropFile(S, ctx, f, null, { tight: true });
      const out = join(dir, `anchor_face_${i}.jpg`);
      if (c) { await cropTo(f, out, c.box); faces.push(out); } else faces.push(f);
    }
    // 2) 原片的构图参考：第一段 1 秒左右的画面，人脸涂成灰块
    const src = await S.localCopy(sb.source.storageKey, dir);
    const raw = await extractFrame(src, Math.min(1, Math.max(0.1, seg.duration / 4)) + (seg.idx === 0 ? 0 : seg.start), join(dir, 'anchor_comp_raw.jpg'), { width: 1080 });
    const fc = await faceCropFile(S, ctx, raw, null);
    const comp = join(dir, 'anchor_comp.jpg');
    if (fc) await ffmpeg(['-i', raw, '-vf', `drawbox=x=iw*${fc.box.x0.toFixed(4)}:y=ih*${fc.box.y0.toFixed(4)}:w=iw*${(fc.box.x1 - fc.box.x0).toFixed(4)}:h=ih*${(fc.box.y1 - fc.box.y0).toFixed(4)}:color=gray:t=fill`, '-q:v', '2', comp]);
    // 3) 产品图（第一张）
    const imgs = [await S.dataUrlOfFile(faces[0]), await S.dataUrlOfFile(faces[1] || faces[0]), await S.dataUrlOfFile(fc ? comp : raw)];
    const prodKey = product?.assetIds?.[0] ? S.asset(product.assetIds[0], p.account_id).storage_key : null;
    if (prodKey) imgs.push(await S.dataUrlOfKey(prodKey, dir, { maxEdge: 1024 }));
    const shot = (sb.shots || []).find((x) => x.end > seg.start && x.start < seg.end);
    const prompt = speechAnchorPrompt({ clothes: shot?.vision?.outfit || '', product: prodKey && product ? { name: product.name, oldProduct: plan?.oldProduct || '', show: '' } : null, scene });
    const r = await S.providers.image.edit({ prompt, images: imgs, size: '1440x2560' });
    S.recordCost(ctx, r.cost, { kind: 'image', note: '定妆照（口播换人物）', label: '换人物' });
    const key = `${prefix}/anchor_${hash}.jpg`;
    const file = join(dir, 'anchor.jpg');
    (await import('node:fs')).writeFileSync(file, r.buffer);
    await S.putFile(key, file);
    const faceKey = `${prefix}/anchor_face_${hash}.jpg`;
    await S.putFile(faceKey, faces[0]);
    const v = { hash, key, faceKey, prompt, at: Date.now() };
    setSb(S, p.id, '$.speechAnchor', v);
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
 * labels：{ products:['@图片3','@图片4'], scene:'@图片5' }（和实际发出去的图片顺序一致）。
 */
export function speechPrompt({ text, voiceRef = '', person = { mode: 'none' }, product = null, plan = {}, scene = '', sceneLabel = '', sceneMode = 'similar', productLabels = [], personWord = '人物', genSec = 0, refSec = 0, plain = false, times = [] }) {
  const V = '@视频1';
  const L = [];
  L.push(`参考${V}，保持人物的动作和神态，将口播稿改成："${text}"${voiceRef ? `，人物音色参考${voiceRef}` : ''}${plain ? '。' : '，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。'}`);
  if (person.mode === 'talk') L.push(`人物：把${V}中的人物换成@视频2里的这个人：脸型、五官、眉眼、鼻子、嘴唇、发型、发色和穿着都以@视频2为准；${V}里人物的长相一律不采用，只采用${V}的动作、表情变化和镜头；@视频2只用来定这个人长什么样、穿什么，@视频2的背景、机位和动作都不采用，@视频2衣服上的徽章和文字不采用。`);
  else if (person.mode === 'anchor') L.push(`人物：把${V}中的人物换成@图片1里的这个人：脸型、五官、眉眼、鼻子、嘴唇、发型、发色、妆容和穿着都以@图片1为准，@图片2是这个人的脸部近照；${V}里人物的长相一律不采用，只采用${V}的动作、表情变化和镜头。`);
  // 12-19 珠宝口播第 3 版：只写「应该怎样」（手是谁的手、节奏跟配音），不点名原片里要去掉的东西——点名反而被保留
  if (person.mode === 'talk') L.push('手：两只手都是@视频2里这个人自己的手。');
  else if (person.mode === 'anchor') L.push('手：两只手都是@图片1里这个人自己的手。');
  // 每句几秒到几秒说（D99，12-20 线上：只写「开口时间跟 @音频1 一致」不够——产品特写那几秒模型乱说一串、有一句说了两遍）。
  // 时间和 @音频1 同一个起点（参考音频从这段第一句开口切起）；看不到人物的产品特写照样按时间说（画外音）
  if (times.length) L.push(`口播：全程只说上面这段新口播，一个字不多、一个字不少，每句只说一遍，不说${V}里原来的话；按这个时间说${voiceRef ? `（和${voiceRef}同步，从第 0 秒开口）` : ''}：${times.map((t) => `${f1(t.from)}~${f1(t.to)}秒说「${t.text}」`).join('；')}；画面是产品特写、看不到人物的时候，声音照样按这个时间说（画外音），不说别的话；说完后看着镜头微笑，不再说话。${voiceRef ? `声音的音色参考${voiceRef}。` : `声音照${V}里的人。`}`);
  else L.push(`口播：全程只说上面这句新口播，一个字不多、一个字不少，不说${V}里原来的话；${voiceRef ? `每句话开口的时间、语速和停顿跟${voiceRef}一致；` : ''}说完后看着镜头微笑，不再说话。${voiceRef ? `声音的音色参考${voiceRef}。` : `声音照${V}里的人。`}`);
  if (refSec > 0 && genSec > refSec + 1) L.push(`时长：成片约 ${Math.round(genSec)} 秒，比${V}长；按${V}的先后顺序把动作和镜头做完，节奏跟着口播放慢一点，不要从头重复${V}的画面。`);
  if (product?.name && productLabels.length) {
    const P = productLabels.join('、');
    const old = noBrand(plan.oldProduct) || '原来的产品';
    const show = plan.show || `展示角度和手持、穿戴方式跟随${V}`;
    L.push(`产品：把${V}中人物手里的${old}换成${P}中的${product.name}${product.parts ? `（${product.parts}）` : ''}，款式、颜色、材质和细节以${P}为准${person.mode === 'anchor' ? '，和@图片1里的一样' : ''}；${show.replace(/[。；]+$/, '')}。`);
  }
  const subs = plan.subs || [];
  const others = (plan.others || []).filter((x) => x.action !== 'delete' && String(x.text || '').trim());
  // 无字版（D98，12-20 用户定）：字由系统照原片加，模型只管人、产品、口播（12-20 试做：这样口播一字不差、画面最顺）
  if (plain) L.push(`画面：这是一条干净的原始素材，画面里只有人物、手里的产品和背景，后期的字幕、花字、标签、箭头、贴纸和彩带特效都不加（这些后面另外加）；${V}里抹糊的小块按周围的画面自然补全。`);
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
  if (person.mode === 'anchor') L.push(`背景：照@图片1里的场景${scene ? `——${trimP(scene)}` : ''}；整体明暗和色调和${V}接近，机位、景别和光线方向照${V}。`);
  else if (sceneLabel) L.push(`背景：把${V}的背景换成${sceneLabel}中的场景：空间、陈设和色调以${sceneLabel}为准，人物站位、机位和光线方向跟随${V}。`);
  else if (sceneMode === 'similar') L.push(`背景：换成和${V}近似的场景${scene ? `——${trimP(scene)}` : ''}；空间布局、墙面、主色调、明暗、灯光和背景虚化程度都和${V}一样，只换上面说的几处小细节；机位、景别和光线方向照${V}。`);
  return L.join('\n');
}
