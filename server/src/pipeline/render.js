// 生成：视频生成视频（参考视频 = 对标生成段）。老板决策（2026-11-29）+ 2026-12-08 拍板 P5 后的流程：
//   1. 每段直接生成成片用的画面（默认 720p）：段与段串行，每段完成即返回给客户看；不满意单段重做。
//   2. 客户逐段看，每段都好了就「合成成片」（finalize：先按最新配音对齐嘴型 → 拼接 + 配音 + 字幕 + 导出），后台进行，完成通知。
//   3. 每段里就要看到核心效果：替换后的人物、产品、动作、节奏，以及按新配音对好的口型（对口型 v1 默认开）。
//   4. 没有「低清小样 → 升高清」两跑：每段只生成一次，客户满意后直接拼接。
// 计费：每次提交即按「成本 × 倍率」扣积分；上游任务失败（上游不计费）→ 这部分积分全额退还（含利润）。
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { id as newId, now, j } from '../db/index.js';
import { loadSkill } from '../prompts/skills/index.js';
import { AppError, ERR, ERROR_TEXT, isRetryable } from '@lj/shared';
import { NonRetryableError, YieldSignal, WaitSignal } from '../queue/index.js';
import { productRefs, personRefs, sceneRef, sceneAsset, lookPlanOf, segmentProducts, segmentProductName, lookedProductNames } from './assets.js';
import { ffmpeg, maskVideo, lastFrame, extractFrame, probe, toDataUrl, buildAudioTrack, sliceAudio, muxPreview, limitFps, cutSegment, headFlash, coverHeadFlash, eraseText } from '@lj/media';
import { fetchBuffer } from '../providers/http.js';
import { latestScript, narrationOf } from './script.js';
import { normalizeContract, checkContract, textsInSegment, modelTextPrompt, subsInSegment, keepsOriginalTexts, originalContract } from './texts.js';
import { textModeOf, outLenOf, tailGenSec, speechByModel, voiceChosen, planSpeech, checkSpeechPlan, speechPlanHash, voiceoverWork, shotGenSec } from './timeline.js';
import { wholeOutfitRequest } from './outfit-whole.js';
import { checkOutfits, planFix, buildFixRef, fixPrompt, spliceFix, steadyTail } from './outfit-fix.js';
import { productSlot, wholeProductPrompt } from './product-whole.js';
import { speechSegPlan, speechScene, speechPersonRefs, speechPrompt, segScenes } from './speech-plan.js';
import { eraseBoxesFor, erasePlanFor } from './text-plan.js';
import { speakerOf } from './video-type.js';
import { allDone } from './parallel.js';

/** 没选背景图时背景怎么处理：客户选了「保持原视频的背景」→ keep；否则按全局（默认 similar：换成相近场景） */
export const sceneModeOf = (S, p) => (p?.settings?.sceneKeep ? 'keep' : S.cfg.videoPrompt?.sceneMode || 'similar');
import { voiceLineHash, voiceParams, staleVoiceLines } from './compose.js';

export const MASK_LEVELS = ['none', 'eyes', 'upper'];
const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);

export function segRow(S, id) {
  const r = S.db.get('SELECT * FROM segments WHERE id=?', id);
  return r && { ...r, shot_indexes: j(r.shot_indexes, []), masked_keys: j(r.masked_keys, {}), contract: j(r.contract, null), look_spans: j(r.look_spans, null) };
}
export function candRows(S, segmentId, quality = null) {
  return S.db.all(`SELECT * FROM candidates WHERE segment_id=? ${quality ? 'AND quality=?' : ''} ORDER BY round, slot`, segmentId, ...(quality ? [quality] : [])).map((c) => ({ ...c, qc: j(c.qc, null), request: j(c.request, null) }));
}
export const setSeg = (S, id, patch) => { const cols = Object.keys(patch); S.db.run(`UPDATE segments SET ${cols.map((c) => `${c}=?`).join(',')}, updated_at=? WHERE id=?`, ...cols.map((c) => patch[c]), now(), id); };
const setCand = (S, id, patch) => { const cols = Object.keys(patch); S.db.run(`UPDATE candidates SET ${cols.map((c) => `${c}=?`).join(',')}, updated_at=? WHERE id=?`, ...cols.map((c) => patch[c]), now(), id); };

export function qcScore(qc) {
  if (!qc) return 0;
  if (qc.hardFail) return 0;
  const s = 0.45 * (qc.productScore ?? 0) + 0.3 * (qc.faceScore ?? 0) + 0.25 * (qc.defectScore ?? 0);
  return Math.round(s * 1000) / 1000;
}

/**
 * 发给视频模型的草稿提示词（D83，「画布式」短句）：
 *   参考/编辑@视频1，保持人物动作、神态、镜头和背景不变，将@图片1中的产品替换进@视频1……
 * 和旧的六段式模板（D43 / sd25-pe 骨架 + LLM 写的 edit_prompt）相比：
 *   - 产品外观只以参考图为准，不再用文字描述产品（旧做法把「白色」放大成「纯白、同款型、无蕾丝」，出了短 A 字裙）；
 *   - 不复述原片动作和原片衣物（旧做法写了「保留首帧披白色毛绒披肩」，成片残留披肩）；
 *   - 不用否定句（「不添加蕾丝」「不要出现文字」反而把这些词喂给模型）；
 *   - 背景：选了背景图就按图换；没选默认换成同类型、氛围相近的场景（2026-12-17）；客户选「保持原视频的背景」才不变。
 * 草稿再交给 optimizeVideoPrompt() 按引擎对应的 skill 优化后才提交。
 * 每段的 contract（LLM 写的 edit_prompt）不再进视频提示词，只留作记录。
 */
export function buildPrompt({ engine, person, products, relay, productName, extraPrompt, textMode = 'overlay', segTexts = [], segSubs = null, sceneMode = 'keep', lookPlan = null, scene = null, noProduct = false, speech = null }) {
  const personN = person.mode === 'asset' ? person.images.length : 0;
  const personLabels = Array.from({ length: personN }, (_, i) => engine.refLabel(i));
  const productLabels = products.map((_, i) => engine.refLabel(personN + i));
  // 背景参考图排在产品图后面、末帧前面（和 render 里实际发出去的图片顺序一致）
  const sceneLabel = scene ? engine.refLabel(personN + products.length) : '';
  const relayLabel = relay ? engine.refLabel(personN + products.length + (scene ? 1 : 0)) : '';
  const V = engine.videoLabel || '@视频1';
  const open = engine.editOpen || '编辑';
  const name = productName || '产品';
  const P = productLabels.join('、');
  // 变装视频（lookPlan 见 segmentLookPlan）：整段普通衣服 / 一段里先后换几套，各有各的写法
  const plan = Array.isArray(lookPlan) && lookPlan.length ? lookPlan : null;
  const plainOnly = !!plan && plan.every((x) => x.productIdx == null);
  const multi = !!plan && !plainOnly && plan.length > 1;
  const labelsOf = (pi) => productLabels.filter((_, i) => (products[i].productIdx ?? 0) === pi);
  // 2026-12-17：没选人物 → 保留原视频里的人（不再默认换成陌生模特）；背景见 sceneMode（没选背景图默认相近场景）
  const keepPerson = person.mode === 'none';
  const changeScene = !!sceneLabel || sceneMode === 'similar';
  // 2026-12-17：作品没有产品（只换口播稿）→ 不写「换产品」那句（模型会把衣服当产品换色），人物穿着和手里的东西照原片
  const bare = noProduct && !plan && !productLabels.length;
  const keep = `${keepPerson ? `人物（长相、发型、体型${bare ? '、穿着' : ''}）、` : ''}人物动作、神态、口型、镜头运动、构图、节奏${changeScene ? '' : '和背景场景'}`;
  // 「参考」+「参考视频」会拼成「参考参考视频」（HAPPYWAN_REF_STYLE=plain 时），这种情况改说「以参考视频为母版」
  const head = V.startsWith(open) ? `以${V}为母版` : `${open}${V}`;
  // 2026-12-18 口播作品（用户给的模板）：人物照原片开口说这段的新口播稿，字幕花字跟着口播稿改；声音照原片，选了配音时参考 @音频1
  const talk = speech && String(speech.text || '').trim();
  const talkHead = talk ? `${V.startsWith('参考') ? `以${V}为母版` : `参考${V}`}，保持人物的动作和神态，将口播稿改成："${talk}"${speech.voiceRef ? `，人物音色参考${speech.voiceRef}` : ''}，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。` : '';
  const lines = [talk ? talkHead : `${head}，保持${V}中的${keep}不变。`];
  if (plainOnly && plan.every((x) => x.before)) lines.push(`这一段是变装前的状态，还没换衣服：人物穿的就是${V}里原来那套衣服，款式、颜色和搭配都和${V}一样，展示方式跟随${V}。`);
  else if (plainOnly) lines.push(`这一段是变装前的状态：${V}中人物的穿着保持${V}里的日常风格（同类近似款），展示方式跟随${V}。`);
  else if (multi) {
    lines.push(`${V}是卡点变装视频，这一段里人物按时间先后换装：`);
    for (const x of plan) {
      const L = x.productIdx == null ? [] : labelsOf(x.productIdx);
      const t = `${fmtSec(x.start)}~${fmtSec(x.end)}秒`;
      if (x.before) lines.push(`${t}：变装前，人物穿的就是${V}里原来那套衣服，款式、颜色和搭配都和${V}一样。`);
      else if (x.productIdx == null) lines.push(`${t}：人物穿着保持${V}里的日常风格（同类近似款）。`);
      else if (L.length) lines.push(`${t}：人物穿${L.join('、')}中的${x.name || '产品'}，款式、颜色、材质和细节以${L.join('、')}为准。`);
      else lines.push(`${t}：人物换穿${x.name || '客户的产品'}。`);
    }
    lines.push(`每次换装都发生在${V}卡点切换的瞬间，切换前后人物、姿态、背景和镜头保持连贯。`);
  } else if (bare) lines.push(`人物的服装、配饰和手里拿的东西保持${V}里的原样，款式和颜色照${V}。`);
  else if (productLabels.length) lines.push(`将${P}中的${name}替换进${V}，换掉${V}中原有的${name}；${name}的款式、颜色、材质和细节以${P}为准，展示角度和手持、穿戴方式跟随${V}。`);
  else lines.push(`把${V}中的${name}换成同品类、配色和纹样明显不同的另一款${name}，展示角度和手持、穿戴方式跟随${V}。`);
  if (personLabels.length) lines.push(`把${V}中的人物换成${personLabels.join('、')}中的人物，动作和神态照${V}演绎。`);
  else if (person.mode === 'text' && person.text) lines.push(`${V}中的人物换成这样一位模特：${person.text}；动作和神态照${V}演绎。`);
  if (sceneLabel) lines.push(`把${V}的背景换成${sceneLabel}中的场景：空间、陈设和色调以${sceneLabel}为准，人物站位、机位和光线方向跟随${V}，人物与新背景的透视和光照融合自然。`);
  else if (sceneMode === 'similar') lines.push(`背景换成与${V}同类型、氛围相近的场景，机位和光线照${V}。`);
  // 帧锚点（wan3 skill：参考素材与首帧互斥，续接段用上一段尾帧作参考图承载）：画面从它的状态开始，接缝才不跳
  if (relayLabel) lines.push(`${relayLabel}是上一段的最后一帧，画面从${relayLabel}的人物姿态和画面状态自然开始，人物和${bare || (plan && (plainOnly || multi)) ? '服装' : name}的外观与它保持一致。`);
  if (!talk) lines.push(textMode === 'model' ? `文字：${modelTextPrompt(segTexts, segSubs ? { subs: segSubs, styleRef: V } : {})}` : '全片画幅保持干净，画面上缘、中部与下缘均为连续场景延伸，纯实拍质感。');
  if (extraPrompt) lines.push(`补充要求：${extraPrompt}`);
  return lines.join('\n');
}

const fmtSec = (x) => String(Math.round(Number(x) * 10) / 10);

/**
 * 变装视频的这一段：每个时间段穿哪件（给 buildPrompt）。
 * 返回 null = 不是变装视频；否则 [{ start, end, name, productIdx }]，productIdx 指向 segmentProducts 的下标，null = 普通衣服。
 * 相邻两段穿同一件就合并（客户给两套选了同一件时，提示词里不写「换装」）。
 */
export function segmentLookPlan(S, p, seg) {
  const plan = lookPlanOf(S, p, seg);
  if (!plan) return null;
  const prods = segmentProducts(S, p, seg);
  const out = [];
  for (const x of plan) {
    const idx = x.product ? Math.max(0, prods.findIndex((y) => y.productId === x.product.productId)) : null;
    const last = out[out.length - 1];
    if (last && last.productIdx === idx && !last.before === !x.before) { last.end = x.end; continue; }
    out.push({ start: x.start, end: x.end, name: x.product?.name || '', productIdx: idx, look: x.look, ...(x.before ? { before: true } : {}) });
  }
  return out;
}

/** 草稿里各参考图的职责（交给优化 LLM，防止它改素材映射） */
export function imageRolesOf({ engine, person, products, relay, productName, scene = null, noProduct = false }) {
  const personN = person.mode === 'asset' ? person.images.length : 0;
  const name = productName || '产品';
  const roles = [];
  for (let i = 0; i < personN; i++) roles.push({ label: engine.refLabel(i), role: '客户的人物参考，只采用五官、发型和体型' });
  products.forEach((x, i) => { const nm = x.productName || name; roles.push({ label: engine.refLabel(personN + i), role: `客户的${nm}参考图，${nm}的外观以它为准` }); });
  if (scene) roles.push({ label: engine.refLabel(personN + products.length), role: '客户的背景参考图：只采用其中的场景环境（空间、陈设、色调），不采用其中的人和物品' });
  if (relay) roles.push({ label: engine.refLabel(personN + products.length + (scene ? 1 : 0)), role: `上一段的最后一帧（帧锚点）：本段画面从它的人物姿态和画面状态开始，${noProduct && !products.length ? '人物和服装' : '人物和产品'}外观与它一致` });
  return roles;
}

/**
 * 优化结果的硬校验：不合格就退回草稿（草稿本身是能用的）。
 * 返回问题描述；没问题返回 ''。
 */
export function checkOptimizedPrompt(text, { videoLabel, imageLabels = [], maxLen = 500 }) {
  const t = String(text || '').trim();
  if (!t) return '优化结果为空';
  if (t.length > maxLen) return `优化结果过长（${t.length} 字，上限 ${maxLen}）`;
  // 把整套分镜模板搬进来了（改已有视频不需要，段落一多就会稀释替换要求）
  if (/【(全局设定|角色设定|场景资产|镜\d+)】/.test(t)) return '优化结果套用了分镜模板';
  if (videoLabel && !t.includes(videoLabel)) return `优化结果丢了母版视频指代 ${videoLabel}`;
  const miss = imageLabels.filter((l) => !t.includes(l));
  if (miss.length) return `优化结果丢了参考图指代 ${miss.join('、')}`;
  // 多出来的编号（比如只有 3 张图却写了 @图片4）会让模型找不到素材
  const sample = imageLabels[0] || '';
  const m = sample.match(/^(.*?)(\d+)$/);
  if (m) {
    const re = new RegExp(`${m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\d+)`, 'g');
    const extra = [...t.matchAll(re)].map((x) => `${m[1]}${x[1]}`).filter((l) => !imageLabels.includes(l));
    if (extra.length) return `优化结果多出了不存在的参考图 ${[...new Set(extra)].join('、')}`;
  }
  return '';
}

/** 草稿写了「背景换成…」，优化结果里却没有「换」背景的意思：返回问题描述；没问题返回 '' */
export function sceneChangeLost(draft, out) {
  if (!/背景换成/.test(String(draft || ''))) return '';
  const said = String(out || '').split(/[。；;\n]/).some((s) => /背景|场景/.test(s) && /换成|换为|替换|更换|改为|改成/.test(s) && !/(背景|场景)[^，,]{0,6}(维持|保持|不变|沿用)/.test(s));
  return said ? '' : '优化结果把「换背景」改没了';
}

/**
 * 提交前必经的一步（D83）：草稿 + 引擎对应的 skill 全文 → LLM → 最终提示词。
 * - 同一份草稿在同一引擎上只优化一次（结果记在任务步骤状态里，让出 worker / 重试都不会重复调用）；
 * - LLM 网络类错误照常抛出，交给队列重试（不会跳过优化直接提交）；
 * - LLM 给的结果不合格（丢指代、多编号、超长、空）才退回草稿，并在日志里说明。
 * 返回 { prompt, opt }，opt 记进候选的 request 里留档。
 */
export async function optimizeVideoPrompt(S, ctx, { engine, draft, roles, segIdx, st, save, mustKeep = [] }) {
  const vp = S.cfg.videoPrompt || {};
  const skill = engine.promptSkill ? loadSkill(engine.promptSkill) : null;
  if (vp.optimize === false) return { prompt: draft, opt: { skipped: 'VIDEO_PROMPT_OPTIMIZE=off' } };
  if (!skill) { ctx.warn(`${engine.label} 没有对应的提示词优化 skill，按草稿提交`); return { prompt: draft, opt: { skipped: 'no-skill' } }; }
  const cacheKey = sha(`${engine.name}|${skill.name}|${draft}|${(mustKeep || []).join('|')}`);
  st.promptOpt = st.promptOpt || {};
  if (st.promptOpt[cacheKey]) return { prompt: st.promptOpt[cacheKey].prompt, opt: { ...st.promptOpt[cacheKey].opt, cached: true } };
  const videoLabel = engine.videoLabel || '@视频1';
  const maxLen = vp.maxLen || 800;
  let out = null;
  let notes = '';
  let problem = '';
  try {
    const r = await S.llm(ctx, 'videoPromptOptimize', { draft, skillTitle: skill.title, skillText: skill.text, engineLabel: engine.label, mode: engine.promptMode || '视频编辑', videoLabel, imageRoles: roles, maxLen, mustKeep }, { model: vp.model, label: `第 ${segIdx + 1} 段提示词优化`, meta: { draft } });
    out = String(r?.prompt || '').trim();
    notes = String(r?.notes || '').slice(0, 300);
    problem = checkOptimizedPrompt(out, { videoLabel, imageLabels: roles.map((x) => x.label), maxLen });
    // 口播作品：口播稿原文和音色参考必须一字不差地留着，改了一个字人物就会说错话 → 退回草稿
    const lost = (mustKeep || []).filter((x) => x && !out.includes(x));
    // 草稿要换背景，优化后写成了「维持背景」（2026-12-23 线上 prj_098ac9bd）→ 退回草稿
    if (!problem) problem = sceneChangeLost(draft, out);
    if (!problem && lost.length) problem = `口播稿 / 音色参考被改动了（${lost.map((x) => `「${String(x).slice(0, 12)}…」`).join('、')}）`;
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || isRetryable(e)) throw e;
    problem = `优化调用失败：${e.message}`;
  }
  if (problem) ctx.warn(`第 ${segIdx + 1} 段提示词优化结果没用上，按草稿提交：${problem}`);
  else ctx.log(`第 ${segIdx + 1} 段提示词已按 ${skill.title} 优化`);
  const prompt = problem ? draft : out;
  const opt = { skill: skill.name, model: vp.model || null, ok: !problem, problem: problem || null, notes: notes || null };
  st.promptOpt[cacheKey] = { prompt, opt };
  save();
  return { prompt, opt };
}

/** 这一段参考视频要擦哪些字：regions 给精细化擦除（D107），boxes 给本地抹糊兜底；不用擦返回 null */
export function eraseJobOf(S, p, seg) {
  if (textModeOf(S, p) === 'model') return null; // 模型写字：不擦原片的字，让模型看得到原来的样式
  // 无字版（D98）：用看原视频时 OCR 精确记下的框；没记下就退回大概的文字框
  const ov = textModeOf(S, p) === 'plan' ? p.storyboard?.overlays?.tracks : null;
  const from = seg.ref_start ?? seg.start, to = seg.ref_end ?? seg.end;
  const rough = ov ? [] : textsInSegment(p.storyboard?.texts || [], seg).filter((t) => !t.boxUnsure && t.box);
  const boxes = ov ? eraseBoxesFor(ov, from, to) : rough.map((t) => ({ ...t.box, start: t.relStart, end: t.relEnd }));
  if (!boxes.length) return null;
  const tracks = ov || rough.map((t) => ({ kind: t.style === '字幕' ? '字幕' : '花字', box: [Number(t.box.x), Number(t.box.y), Number(t.box.x) + Number(t.box.w), Number(t.box.y) + Number(t.box.h)], start: from, end: to }));
  return { boxes, regions: erasePlanFor(tracks, from, to) };
}

/**
 * 参考视频的准备（D107）：片头闪一下的封面先盖掉，再把原片的字擦干净。同一段同时只做一次——
 * 看完原视频就先在后台做（prefetchClean，擦一段要两三分钟），轮到生成这一段时直接等它的结果。
 * 返回 { key, cost, warn }；key = 处理好的片段（没有要处理的就是原来的 clip_key）。
 */
const cleaning = new Map();
function startClean(S, p, seg) {
  const job = eraseJobOf(S, p, seg);
  const head = Number(seg.start) < 0.05 && !p.storyboard?.outfitWhole; // 卡点变装开头的快闪是节奏的一部分，不动
  if (!job && !head) return null;
  const id = `${seg.clip_key}|${sha(JSON.stringify([job, head]))}`;
  if (cleaning.has(id)) return cleaning.get(id);
  const run = async () => {
    const dir = S.tmpDir('clean');
    try {
      let key = seg.clip_key, src = null, warn = '', cost = null;
      // 只是看看片头有没有闪一下封面：片段取不到就当没有，不为这个让整段失败
      try { src = await S.localCopy(key, dir); } catch (e) { if (job) throw e; return { key, cost, warn }; }
      if (head) {
        const sec = await headFlash(src).catch(() => 0);
        if (sec > 0) {
          src = await coverHeadFlash(src, join(dir, 'head.mp4'), sec);
          key = seg.clip_key.replace(/\.mp4$/, '_head.mp4');
          await S.putFile(key, src);
        }
      }
      if (!job) return { key, cost, warn };
      const out = join(dir, 'clean.mp4');
      const outKey = seg.clip_key.replace(/\.mp4$/, '_clean.mp4');
      const er = S.providers.textEraser;
      if (er?.enabled && job.regions) {
        try {
          const info = await probe(src);
          const raw = join(dir, 'erased.mp4');
          // 没成先再来一次：退回本地抹糊的画面，视频模型会把糊痕照着画出来，等于白花生成的钱（D107）
          const go = async () => er.erase({ url: await S.modelUrl(key), ...job.regions, out: raw, durationSec: info.duration });
          const r = await go().catch((e) => { if (/超时/.test(e.message)) throw e; return go(); });
          cost = r.cost;
          const got = await probe(raw);
          if (Math.abs(got.duration - info.duration) > 0.3 || Math.abs(got.width / got.height - info.width / info.height) > 0.02) throw new Error(`擦完的片段对不上（${got.width}×${got.height}，${got.duration.toFixed(2)} 秒）`);
          // 擦完的文件码率很高（16 秒 40MB），压回正常大小再发给视频模型；声音用原来的
          await ffmpeg(['-i', raw, '-i', src, '-map', '0:v:0', '-map', '1:a?', '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'copy', '-movflags', '+faststart', out]);
          await S.putFile(outKey, out);
          return { key: outKey, cost, warn };
        } catch (e) { warn = `原片的字没擦干净（${e.message}），先用老办法抹掉，字的位置可能会有点糊`; }
      }
      await eraseText(src, out, job.boxes);
      await S.putFile(outKey, out);
      return { key: outKey, cost, warn };
    } finally { S.rmTmp(dir); }
  };
  const p1 = run();
  cleaning.set(id, p1);
  p1.catch(() => cleaning.delete(id)); // 没成的下次重来
  return p1;
}
/** 看完原视频就先在后台擦字（不挡流程、不报错；真正用到时再记费用） */
export function prefetchClean(S, projectId) {
  if (!S.providers.textEraser?.enabled) return;
  const p = S.project(projectId);
  for (const r of S.db.all("SELECT id FROM segments WHERE project_id=? AND coalesce(kind,'')!='tail' ORDER BY idx", projectId)) {
    const seg = segRow(S, r.id);
    if (seg?.clip_key && !seg.masked_keys?.clean) startClean(S, p, seg)?.catch(() => {});
  }
}

/** 默认路径「参考帧先擦字」：把这一段参考视频里的原片文字擦掉，模型才会出干净画面 */
async function ensureCleanClip(S, ctx, p, seg) {
  if (seg.masked_keys?.clean) return seg.masked_keys.clean;
  const job = startClean(S, p, seg);
  if (!job) return seg.clip_key;
  let done = false;
  job.then(() => { done = true; }, () => { done = true; });
  await Promise.race([job.catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  if (!done) ctx.log(`第 ${seg.idx + 1} 段：正在把原片的字擦干净，忙的时候要几分钟`);
  while (!done) { ctx.checkCancel?.(); await Promise.race([job.catch(() => {}), new Promise((r) => setTimeout(r, 2000))]); }
  const r = await job;
  if (r.cost && !r.billed) { r.billed = true; S.recordCost(ctx, r.cost, { kind: 'video', note: `擦掉原片的字 段${seg.idx + 1}`, label: `第 ${seg.idx + 1} 段画面处理` }); }
  if (r.warn) ctx.warn(`第 ${seg.idx + 1} 段${r.warn}`);
  const masked = { ...(seg.masked_keys || {}), clean: r.key };
  setSeg(S, seg.id, { masked_keys: masked });
  seg.masked_keys = masked;
  return r.key;
}

async function ensureMaskedClip(S, ctx, p, seg, level, dir) {
  const base = await ensureCleanClip(S, ctx, p, seg);
  if (level === 'none') return base;
  if (seg.masked_keys?.[level]) return seg.masked_keys[level];
  ctx.log(`第 ${seg.idx + 1} 段：换一种画面处理方式重试`);
  const shots = (p.storyboard?.shots || []).filter((s) => seg.shot_indexes.includes(s.index));
  const timeline = [];
  for (const sh of shots) {
    for (const k of ['first', 'mid', 'last']) {
      const key = sh.keyframes?.[k];
      if (!key) continue;
      const t = (k === 'first' ? sh.start : k === 'mid' ? (sh.start + sh.end) / 2 : sh.end) - seg.start;
      try {
        const r = await S.providers.face.detect(await S.dataUrlOfKey(key, dir), { hasFace: sh.vision?.faceVisible !== false });
        S.recordCost(ctx, r.cost, { kind: 'vision', note: '人脸检测（打码）', label: `第 ${seg.idx + 1} 段画面处理` });
        const f = [...r.faces].sort((a, b) => b.w * b.h - a.w * a.h)[0];
        if (f) timeline.push({ t: Math.max(0, t), box: f });
      } catch (e) { ctx.warn(`人脸位置识别失败：${e.message}`); }
    }
  }
  if (!timeline.length) timeline.push({ t: 0, box: { x: 0.3, y: 0.1, w: 0.4, h: 0.26 } });
  const src = await S.localCopy(base, dir);
  const out = join(dir, `seg_${seg.idx}_mask_${level}.mp4`);
  await maskVideo(src, out, timeline, level);
  const key = seg.clip_key.replace(/\.mp4$/, `_mask_${level}.mp4`);
  await S.putFile(key, out);
  const masked = { ...(seg.masked_keys || {}), [level]: key };
  setSeg(S, seg.id, { masked_keys: masked });
  seg.masked_keys = masked;
  return key;
}

/**
 * 送模型前的帧率兜底：Seedance 2.5 视频编辑要求参考视频帧率 ≤60 fps，手机素材常见 60.002 fps，
 * 超一点点就 400 InvalidParameter（"video frame rate ... must be less than or equal to 60"）。
 * 新切的片段在 cutSegment 已限制过帧率；这里兜住存量片段（本次改造前就已上传到存储里的）。
 * 压过帧率的版本按 _fps60 后缀缓存到存储，同一段不重复重编码。
 */
/**
 * 画外旁白的参考视频（D107）：去掉声音（留着旁白模型会跟着念），再放慢到要生成的长度——
 * 叠化那几帧去掉以后短了一点，直接在参考里补齐，生成出来的画面就是正常速度，不用合成时再拉。
 */
async function muteClip(S, ctx, seg, key, dir, genSec) {
  const src = await S.localCopy(key, dir);
  const info = await probe(src);
  const k = genSec / info.duration;
  const slow = k > 1.03;
  const outKey = key.replace(/\.mp4$/, `_mute${slow ? Math.round(genSec * 100) : ''}.mp4`);
  if (await S.storage.exists(outKey).catch(() => false)) return outKey;
  const out = join(dir, `mute_${seg.idx}.mp4`);
  const fps = Math.min(30, Math.round(info.fps || 30));
  await ffmpeg(['-i', src, '-an', ...(slow ? ['-vf', `setpts=PTS*${k.toFixed(4)},minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`] : []), '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out], { timeoutMs: 10 * 60e3 });
  await S.putFile(outKey, out);
  return outKey;
}

async function ensureModelSafeClip(S, ctx, p, seg, key, dir) {
  // 帧率兜底是尽力而为：拿不到文件 / 探测失败都不能挡住生成（否则一个读盘问题会让整段做不出来）。
  // 真超帧率时上游会 400，那时按 PROVIDER_REJECT 落失败，客户能看懂，也有人在日志里能看到原始原因。
  let src;
  try { src = await S.localCopy(key, dir); } catch (e) { ctx.warn(`第 ${seg.idx + 1} 段参考片段读不到，先按原样提交：${e.message}`); return key; }
  const info = await probe(src).catch(() => null);
  if (!info || !(info.fps > 60)) return key;
  const cached = seg.masked_keys?.fps60;
  if (cached && cached.startsWith(key.replace(/\.mp4$/, ''))) return cached;
  ctx.log(`第 ${seg.idx + 1} 段：原片 ${info.fps} 帧/秒，先降到 60 帧再交给模型`);
  const out = join(dir, `seg_${seg.idx}_fps60.mp4`);
  const r = await limitFps(src, out, { maxFps: 60 }).catch(() => ({ changed: false }));
  if (!r.changed) return key;
  const outKey = key.replace(/\.mp4$/, '_fps60.mp4');
  await S.putFile(outKey, r.out);
  const masked = { ...(seg.masked_keys || {}), fps60: outKey };
  setSeg(S, seg.id, { masked_keys: masked });
  seg.masked_keys = masked;
  return outKey;
}


/**
 * 真人素材的兜底引擎：Seedance 2.5 的视频编辑只要参考视频里有真人就返回
 * InputVideoSensitiveContentDetected.PrivacyInformation，打码三级也救不回来（打码后依然是真人画面）。
 * 这时改投 HappyWan（全能参考，不吃这条审核），默认 720P。
 * 返回 null 表示没有可用兜底（没配密钥 / 关掉了开关 / 当前就是它）。
 */
function privacyFallback(S, engine) {
  if (S.cfg.video.happywan?.fallbackOnPrivacy === false) return null;
  if (engine?.name === 'happywan') return null;
  const hw = S.providers.video.get?.('happywan');
  return hw && hw !== engine ? hw : null;
}
/** 兜底引擎按自己的口径报清晰度（HappyWan 只认 480P/720P/1080P，默认 720P） */
const happyWanResLabel = (S) => String(S.cfg.video.happywan?.resolution || '720p').toUpperCase();

/**
 * 切到兜底引擎时重建参考图：主引擎（Seedance）吃 dataURL，HappyWan 的 input.media[].url 必须是公网可访问地址。
 * products / relayKey 都带原始存储 key，换成 modelUrl() 预签名地址；人物图是 asset://（HappyWan 不认），
 * 切换前已降级成人物外貌文字描述，不再放图。
 */
/** 我的人物的照片（公网地址，最多 2 张）：发给 HappyWan 当换人参考 */
async function portraitPhotoUrls(S, portrait) {
  const out = [];
  for (const aid of (portrait?.asset_ids || []).slice(0, 2)) {
    try { out.push({ url: await S.modelUrl(S.asset(aid).storage_key), label: `人物照片${out.length + 1}` }); } catch (_) {}
  }
  return out;
}

/** 口播作品发给 HappyWan 的素材：人物（定妆照 + 脸部近照）→ 产品图 → 背景参考图 → 上一段末帧；说话视频单独放 videos（@视频2） */
async function speechRequestOf(S, engine, sp, { products, scene, relayKey }) {
  const personImgs = sp.per.images || [];
  const prodImgs = sp.noShow ? [] : await fallbackImages(S, products, null, null);
  // 定妆照已经定了背景（和人物、衣服是同一张图），不再另发背景图 / 末帧
  const anchor = sp.per.mode === 'anchor';
  const sceneImgs = !anchor && scene?.key ? [{ url: await S.modelUrl(scene.key), label: '背景参考图' }] : [];
  const relayImgs = !anchor && relayKey ? [{ url: await S.modelUrl(relayKey), label: '上一段末帧' }] : [];
  const images = [...personImgs, ...prodImgs, ...sceneImgs, ...relayImgs];
  const lab = (i) => engine.refLabel(i);
  return {
    images,
    videos: (sp.per.videos || []).map((v) => ({ url: v.url })),
    productLabels: prodImgs.map((_, i) => lab(personImgs.length + i)),
    sceneLabel: sceneImgs.length ? lab(personImgs.length + prodImgs.length) : '',
    relayLabel: relayImgs.length ? lab(personImgs.length + prodImgs.length + sceneImgs.length) : '',
  };
}

async function fallbackImages(S, products, relayKey, scene = null) {
  const out = [];
  for (const x of products) {
    if (!x?.key) continue;
    try { out.push({ url: await S.modelUrl(x.key), label: x.label }); } catch (_) {}
  }
  if (scene?.key) { try { out.push({ url: await S.modelUrl(scene.key), label: '背景参考图' }); } catch (_) {} }
  if (relayKey) { try { out.push({ url: await S.modelUrl(relayKey), label: '上一段末帧' }); } catch (_) {} }
  return out;
}

/** 一段里有好几件产品时，把各自的不可变属性合成一份（带上产品名，免得混） */
function mergeImmutable(prods) {
  if (prods.length <= 1) return prods[0]?.immutable;
  const other = prods.map((x) => (x.immutable?.other ? `${x.name}：${x.immutable.other}` : '')).filter(Boolean).join('；');
  return other ? { other } : {};
}
/** 给质检看的「这一段先后穿什么」 */
function lookNoteOf(plan, prods) {
  return plan.map((x) => `${fmtSec(x.start)}~${fmtSec(x.end)} 秒${x.before ? '变装前，人物穿和原视频一样的衣服（不展示客户产品）' : x.productIdx == null ? '人物穿日常衣服（不展示客户产品）' : `人物穿「${prods[x.productIdx]?.name || '产品'}」`}`).join('；');
}

/** 这一段开头和上一段结尾穿的不是同一件（卡点变装的硬切点）：不接上一段末帧，否则会把上一套衣服带进来 */
export function outfitBreakBefore(S, p, seg) {
  if (!seg || !(seg.idx > 0)) return false;
  const prev = S.db.get('SELECT id FROM segments WHERE project_id=? AND idx=?', p.id, seg.idx - 1);
  const a = prev && lookPlanOf(S, p, segRow(S, prev.id));
  const b = lookPlanOf(S, p, seg);
  if (!a?.length || !b?.length) return false;
  return (a[a.length - 1].product?.productId || null) !== (b[0].product?.productId || null);
}

/** 出片检查里这几类说明「没换对」：分数直接压到不合格，页面上提醒客户（只提醒，不自动重做；D107） */
const MUST_FIX = new Set(['smear', 'extra', 'mouth', 'scene', 'person']);
async function runQc(S, ctx, p, cand, videoFile, dir, person, seg) {
  const { duration } = await probe(videoFile);
  const frames = [];
  const sb = S.project(p.id).storyboard || {};
  const speaking = speechByModel(S, p);
  const voiceover = speaking && (voiceoverWork(S, S.project(p.id)) || speakerOf(sb, seg, { videoType: p.settings?.videoType }) === 'off');
  const noShow = speaking && sb.speechSeg?.[seg.id]?.productShown === false;
  for (const [i, r] of [0.12, 0.38, 0.62, 0.9, ...(speaking ? [0.985] : [])].entries()) {
    const f = await extractFrame(videoFile, duration * r, join(dir, `qc_${cand.id}_${i}.jpg`), { width: 720 });
    frames.push({ url: await toDataUrl(f, { maxEdge: 1024 }), label: `生成视频第 ${i + 1} 帧（${(duration * r).toFixed(1)} 秒）` });
  }
  // 原视频同样位置的画面：衣服、动作、标志物都要和它比（以前只有人物照片可比，照片里穿的不一样也被判成没换对）
  const origs = [];
  if (speaking && seg.kind !== 'tail' && sb.source?.storageKey) {
    try {
      const src = await S.localCopy(sb.source.storageKey, dir);
      for (const [i, r] of [0.12, 0.5, 0.9].entries()) {
        const f = await extractFrame(src, Number(seg.start) + (Number(seg.end) - Number(seg.start)) * r, join(dir, `qc_${cand.id}_o${i}.jpg`), { width: 540 });
        origs.push({ url: await toDataUrl(f, { maxEdge: 720 }), label: `原视频的画面 ${i + 1}` });
      }
    } catch (e) { ctx.warn(`检查时没取到原视频画面：${e.message}`); }
  }
  const prods = (noShow ? [] : await productRefs(S, p, dir, 3, seg)).map((x, i) => ({ ...x, label: `产品参考图${i + 1}${x.productName ? `（${x.productName}）` : ''}` }));
  const plan = segmentLookPlan(S, p, seg);
  const segProds = segmentProducts(S, p, seg);
  const persons = [];
  if (person.portrait) for (const aid of person.portrait.asset_ids.slice(0, 1)) persons.push({ url: await S.dataUrlOfKey(S.asset(aid).storage_key, dir), label: '人物参考图' });
  const tmode = textModeOf(S, p);
  const sc0 = latestScript(S, p.id);
  const expectTexts = tmode === 'model' ? [
    ...textsInSegment(p.settings.textContract || [], seg).filter((t) => t.action !== 'delete' && t.style !== '字幕').map((t) => t.text),
    ...(p.storyboard?.timeline?.custom ? subsInSegment(sc0?.lines, seg).map((x) => x.text) : []),
  ] : [];
  const qc = await S.llm(ctx, 'qc', { productName: segmentProductName(S, p, seg) || p.product?.name || '产品', immutable: plan ? mergeImmutable(segProds) : p.product?.immutable, hasPerson: persons.length > 0, hasProduct: prods.length > 0,
    noProduct: !!plan && plan.every((x) => x.productIdx == null), before: !!plan && plan.every((x) => x.before), keepOutfit: !plan && !prods.length && !p.product?.name, lookNote: plan && plan.length > 1 ? lookNoteOf(plan, segProds) : '', maskUsed: cand.mask && cand.mask !== 'none', textMode: tmode, expectTexts, noShow, voiceover, hasOrig: origs.length > 0,
    sceneChange: speaking && origs.length > 0 && sceneModeOf(S, p) === 'similar' && !sceneAsset(S, p) }, {
    vision: true, model: S.cfg.vision.qcModel, images: [...prods, ...persons, ...origs, ...frames], meta: { candidateId: cand.id, maskBarsDrawn: cand._maskBarsDrawn, hasPerson: persons.length > 0 }, label: `第 ${seg.idx + 1} 段检查`,
  });
  const checked = await confirmMustFix(S, ctx, qc, { frames, origs, persons, n: seg.idx + 1 });
  return { ...checked, score: mustFixOf(checked).length ? Math.min(qcScore(checked), 0.6) : qcScore(checked) };
}
const mustFixOf = (qc) => (Array.isArray(qc?.issues) ? qc.issues : []).filter((x) => x && MUST_FIX.has(x.type) && x.severity === 'high');
/**
 * 「没换对」的问题单独复核一次（2026-12-26 真机：国风第 1 段背景明明换成了钟楼，检查却说「金色雕像还在」——
 * 原片画面和生成画面一起看，模型把原片那张当成了生成的第 1 帧）。复核时新视频的画面排在前面，先说清楚看到了什么再判断；
 * 复核说不成立的去掉，拿不准或复核没做成的照样保留（宁可多提醒，不漏）。
 */
export async function confirmMustFix(S, ctx, qc, { frames = [], origs = [], persons = [], n = 1 } = {}) {
  const must = mustFixOf(qc);
  if (!must.length || !frames.length) return qc;
  const orig = must.some((x) => x.type === 'scene' || x.type === 'person') ? origs.slice(0, 2) : []; // 两张：只给一张时碰上转场或虚化，会看不出是同一个地方
  const model = must.some((x) => x.type === 'person') ? persons.slice(0, 1) : [];
  let items = [];
  try {
    const r = await S.llm(ctx, 'qcConfirm', { issues: must.map((x) => ({ type: x.type, issue: String(x.issue || '') })), frames: frames.length, origs: orig.length, hasModel: model.length > 0 }, {
      vision: true, model: S.cfg.vision.qcModel, label: `第 ${n} 段复核`,
      images: [...frames.map((f, i) => ({ url: f.url, label: `图${i + 1}：新视频` })), ...orig.map((f, i) => ({ url: f.url, label: `图${frames.length + 1 + i}：原视频（只用来对照）` })), ...model.map((f) => ({ url: f.url, label: `图${frames.length + orig.length + 1}：模特照片（只用来对照）` }))],
    });
    items = Array.isArray(r?.items) ? r.items : [];
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
    ctx.warn(`第 ${n} 段的问题没复核成，先照原样提醒：${e.message}`);
    return qc;
  }
  const wrong = new Set(must.filter((x, i) => items.find((k) => Number(k?.no) === i + 1)?.real === false));
  if (!wrong.size) return qc;
  ctx.log(`第 ${n} 段复核：${[...wrong].map((x) => x.issue).join('；')}——看错了，去掉`);
  const issues = qc.issues.filter((x) => !wrong.has(x));
  const clean = !issues.some((x) => x?.severity === 'high');
  return { ...qc, issues, ...(clean ? { hardFail: false, summary: issues.length ? qc.summary : '检查通过' } : {}), ...([...wrong].some((x) => x.type === 'person') && !mustFixOf({ issues }).some((x) => x.type === 'person') ? { faceScore: Math.max(qc.faceScore ?? 0, 0.85) } : {}) };
}

// —— 配音轨 / 对口型 / 每段配声 ——

/** 与某段时间重叠的配音句子的指纹：配音变了才需要重做这段的口型和配声 */
export function segVoiceHash(sc, seg) {
  const lines = (sc?.voice?.lines || []).filter((v) => v.start < seg.end && v.start + v.duration > seg.start);
  return lines.length ? sha(lines.map((v) => `${v.hash}@${v.start}`).join('|')) : 'silent';
}

/** 整条「只有人声」的配音轨（按配音指纹缓存到存储） */
async function ensureVoiceTrack(S, p, sc, dir) {
  const lines = sc?.voice?.lines || [];
  if (!lines.length) return null;
  // 配音轨总长 = 成片总长（口播比原片长时包括片尾续拍那几秒）
  const total = Math.max(outLenOf(p.storyboard) || 0, lines.at(-1).start + lines.at(-1).duration);
  const h = sha(lines.map((v) => `${v.hash}@${v.start}`).join('|') + `|${total}`);
  const key = `${S.keyPrefix(p.account_id, p.id)}/voice/track_${h}.m4a`;
  const local = join(dir, `track_${h}.m4a`);
  if (await S.storage.exists(key)) { await S.storage.download(key, local); return { key, file: local }; }
  const vl = [];
  for (const v of lines) vl.push({ file: await S.localCopy(v.key, dir), start: v.start });
  await buildAudioTrack({ lines: vl, duration: total, out: local });
  await S.putFile(key, local);
  return { key, file: local };
}

/**
 * 候选的后处理：对口型（有人脸 + 这段有口播时）+ 配上本段配音（方便客户直接试看试听）。
 * 对口型失败不影响流程：保留原画面并提示客户可以单段重做。
 */
export async function postprocessCandidate(S, ctx, p, seg, cand, dir) {
  const sc = latestScript(S, p.id);
  const vh = segVoiceHash(sc, seg);
  // 口播作品：人物已经在画面里用原片的声音（或参考配音的音色）把话说了，不再对口型、不再配配音，试看就是这一版本身
  const muted = voiceoverWork(S, S.project(p.id)); // 画外旁白：视频里没有声音，试看配上系统配音，不对口型
  if (speechByModel(S, p) && !muted) {
    setCand(S, cand.id, { lipsync_key: null, preview_key: cand.video_key, voice_hash: vh });
    return { lipKey: null, previewKey: cand.video_key, voiceHash: vh };
  }
  const track = vh === 'silent' ? null : await ensureVoiceTrack(S, p, sc, dir);
  let slice = null;
  if (track) slice = await sliceAudio(track.file, seg.start, seg.duration, join(dir, `slice_${cand.id}.m4a`));
  const base = cand.video_key.replace(/\.mp4$/, '');
  let lipKey = null;
  // 画外旁白：人物本来就不开口，不能对口型（对了嘴就动起来了）
  const lip = muted || speakerOf(p.storyboard, seg, { videoType: p.settings?.videoType }) === 'off' ? { enabled: false } : S.providers.lipsync;
  // 同一版画面 + 同一份配音已经对过口型（扣过费、文件已存）：重试时直接复用，不再对、不再扣
  const lipDone = `${base}_lip_${vh}.mp4`;
  if (lip.enabled && seg.has_face && slice && await S.storage.exists(lipDone).catch(() => false)) lipKey = lipDone;
  else if (lip.enabled && seg.has_face && slice) {
    const label = `第 ${seg.idx + 1} 段对口型`;
    try {
      S.precheck(p, seg.duration * (lip.pricePerSec || 0), label);
      const sliceKey = `${base}_voice_${vh}.m4a`;
      await S.putFile(sliceKey, slice);
      ctx.progress(0.9, `第 ${seg.idx + 1} 段按新配音对口型`);
      const r = await lip.sync({ videoUrl: await S.modelUrl(cand.video_key), audioUrl: await S.modelUrl(sliceKey), durationSec: seg.duration });
      S.recordCost(ctx, r.cost, { kind: 'lipsync', note: `对口型 段${seg.idx + 1}`, label });
      const f = join(dir, `${cand.id}_lip.mp4`);
      writeFileSync(f, await fetchBuffer(r.videoUrl));
      lipKey = `${base}_lip_${vh}.mp4`;
      await S.putFile(lipKey, f);
    } catch (e) {
      if (e.code === ERR.CREDIT_CAP || e.code === ERR.INSUFFICIENT_CREDITS) throw e;
      ctx.warn(`第 ${seg.idx + 1} 段口型没对上，先保留原画面（可以单段重做）：${e.message}`);
    }
  }
  // 每段都配一条带本段配音的试看文件：客户在页面里直接看到「这一段做出来是什么样」
  const v = await S.localCopy(lipKey || cand.video_key, dir);
  const out = join(dir, `${cand.id}_preview.mp4`);
  await muxPreview({ video: v, audio: slice, out, duration: seg.duration });
  const previewKey = `${base}_preview_${vh}.mp4`;
  await S.putFile(previewKey, out);
  setCand(S, cand.id, { lipsync_key: lipKey, preview_key: previewKey, voice_hash: vh });
  return { lipKey, previewKey, voiceHash: vh };
}

// —— 口播核对（2026-12-18）：每段出片后把它的声音转成文字，和这段该说的话比，多说 / 漏说 / 读错多了就标出来 ——
const normSpeech = (t) => [...String(t || '').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')];
function editDistance(a, b) {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}
/**
 * 该说的 vs 听到的：cer = 编辑距离 / 该说的字数；ratio = 听到的字数 / 该说的字数（多说一遍会明显 >1）。
 * 不合格：cer > 0.2，或 ratio > 1.3（多说了），或 ratio < 0.7（漏说了）。标点、空格不算。
 */
export function speechDiff(expect, heard) {
  const a = normSpeech(expect), b = normSpeech(heard);
  if (!a.length) return { cer: 0, ratio: 1, ok: true };
  const cer = Math.round((editDistance(a, b) / a.length) * 1000) / 1000;
  const ratio = Math.round((b.length / a.length) * 1000) / 1000;
  return { cer, ratio, ok: cer <= 0.2 && ratio <= 1.3 && ratio >= 0.7 };
}
/** 核对这一版的口播；结果并进自动检查（不合格：记一条问题、分数压到 0.5 以下，交给自动重做或请客户看） */
async function speechAudioCheck(S, ctx, p, seg, videoKey, localFile, speech, qc) {
  if (!speech?.text) return qc;
  let r;
  try {
    const durationSec = (await probe(localFile)).duration || seg.duration;
    const url = S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(videoKey);
    r = await S.providers.asr.transcribe({ url, durationSec, meta: { purpose: 'speechCheck', durationSec, lines: speech.lines.map((l) => l.text) } });
    S.recordCost(ctx, r.cost, { kind: 'asr', note: `口播核对 段${seg.idx + 1}`, label: `第 ${seg.idx + 1} 段口播核对` });
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
    ctx.warn(`第 ${seg.idx + 1} 段口播没核对成（不影响这一版）：${e.message}`);
    return qc;
  }
  const heard = (r.sentences || []).map((x) => x.text).join('');
  const d = speechDiff(speech.text, heard);
  // 字级时间留给成片的字幕：说到哪句出哪句（D107）
  const words = (r.sentences || []).flatMap((x) => x.words || []).filter((w) => w && Number.isFinite(Number(w.s)) && Number.isFinite(Number(w.e))).map((w) => ({ w: String(w.w || ''), s: Math.round(w.s * 100) / 100, e: Math.round(w.e * 100) / 100 }));
  const check = { expect: speech.text, heard, ...d, ...(words.length ? { words } : {}) };
  if (d.ok) { ctx.log(`第 ${seg.idx + 1} 段口播核对通过（差 ${Math.round(d.cer * 100)}%）`); return { ...qc, speech: check }; }
  const why = d.ratio > 1.3 ? '多说了' : d.ratio < 0.7 ? '漏说了' : '说错的字比较多';
  const issue = `口播和稿子对不上（${why}，差 ${Math.round(d.cer * 100)}%）：应说「${speech.text.slice(0, 40)}」，听到「${heard.slice(0, 40)}」`;
  ctx.warn(`第 ${seg.idx + 1} 段${issue}`);
  return { ...qc, speech: check, issues: [...(qc.issues || []), { type: 'speech', severity: 'high', issue }], summary: `${issue}；${qc.summary || ''}`, score: Math.min(qc.score ?? 0, 0.5) };
}

/**
 * 口播作品这一段说哪几句：读配音排好时间后定死的分句（storyboard.timeline.speechPlan）；
 * 没有、或文案 / 配音时间变了就重新分一次存下。分句检查（每句正好归一段）不过就报错、不生成、不花钱。
 */
/** 这一段每句几秒到几秒说：和发给模型的参考音频同一个起点（参考音频从第一句开口切起，见 speechVoiceRef） */
export function speechTimesOf(speech) {
  const ls = (speech?.lines || []).filter((l) => String(l.text || '').trim());
  if (!ls.length) return [];
  const a = Math.max(0, Number(ls[0].start) || 0);
  return ls.map((l) => ({ text: String(l.text).trim(), from: Math.max(0, (Number(l.start) || 0) - a), to: Math.max(0, (Number(l.end) || 0) - a) }));
}
export function speechOfSegment(S, p, seg) {
  const lines = latestScript(S, p.id)?.lines || [];
  const hash = sha(speechPlanHash(lines));
  let plan = S.project(p.id).storyboard?.timeline?.speechPlan;
  if (!plan || plan.hash !== hash) {
    const segs = S.db.all('SELECT idx, start, end FROM segments WHERE project_id=? ORDER BY idx', p.id);
    const by = planSpeech(lines, segs);
    plan = { hash, by, problems: checkSpeechPlan(by, lines), at: now() };
    // 只改 timeline.speechPlan 这一项（各段同时在跑，不能整份 storyboard 读了再写回去）
    S.db.run("UPDATE projects SET storyboard=json_set(storyboard,'$.timeline.speechPlan',json(?)) WHERE id=?", JSON.stringify(plan), p.id);
  }
  if (plan.problems?.length) throw new NonRetryableError(ERR.BAD_INPUT, `分句检查没通过：${plan.problems.join('；')}`);
  const own = (plan.by?.[seg.idx] || []).map((i) => lines[i]).filter((l) => l && String(l.text || '').trim());
  return { lines: own, text: own.map((l) => String(l.text).trim()).join(''), end: own.length ? Math.max(...own.map((l) => Number(l.end) || 0)) : seg.end };
}

/** 容易被念错的多音字（2026-12-18 真机：「直播这行为什么」的「行」被念成 xíng）。常用且基本不会错的（了着的地得和都要中）不放 */
export const POLYPHONES = new Set([...'行重长还为调乐觉差便降率藏传处种难转数卷期量相空朝度奇区校系省血缩薄背强散盛宿似载涨尽单晕仔扎折称弹恶给模露没泊冲当倒教发']);
/** 每个多音字真实的读音（不带声调）：模型给的拼音不在里面就不用（12-20 线上：「这种」的「种」被标成 zhè） */
export const POLY_READINGS = {
  行: ['xing', 'hang'], 重: ['zhong', 'chong'], 长: ['chang', 'zhang'], 还: ['hai', 'huan'], 为: ['wei'], 调: ['tiao', 'diao'], 乐: ['le', 'yue'], 觉: ['jue', 'jiao'],
  差: ['cha', 'chai', 'ci'], 便: ['bian', 'pian'], 降: ['jiang', 'xiang'], 率: ['lv', 'lu', 'shuai'], 藏: ['cang', 'zang'], 传: ['chuan', 'zhuan'], 处: ['chu'], 种: ['zhong'],
  难: ['nan'], 转: ['zhuan'], 数: ['shu', 'shuo'], 卷: ['juan'], 期: ['qi', 'ji'], 量: ['liang'], 相: ['xiang'], 空: ['kong'], 朝: ['chao', 'zhao'], 度: ['du', 'duo'],
  奇: ['qi', 'ji'], 区: ['qu', 'ou'], 校: ['xiao', 'jiao'], 系: ['xi', 'ji'], 省: ['sheng', 'xing'], 血: ['xue', 'xie'], 缩: ['suo'], 薄: ['bao', 'bo'], 背: ['bei'],
  强: ['qiang', 'jiang'], 散: ['san'], 盛: ['sheng', 'cheng'], 宿: ['su', 'xiu'], 似: ['si', 'shi'], 载: ['zai'], 涨: ['zhang'], 尽: ['jin'], 单: ['dan', 'shan', 'chan'],
  晕: ['yun'], 仔: ['zai', 'zi'], 扎: ['zha', 'za'], 折: ['zhe', 'she'], 称: ['cheng', 'chen'], 弹: ['tan', 'dan'], 恶: ['e', 'wu'], 给: ['gei', 'ji'], 模: ['mo', 'mu'],
  露: ['lu', 'lou'], 没: ['mei', 'mo'], 泊: ['bo', 'po'], 冲: ['chong'], 当: ['dang'], 倒: ['dao'], 教: ['jiao'], 发: ['fa'],
};
const TONE = { ā: 'a', á: 'a', ǎ: 'a', à: 'a', ē: 'e', é: 'e', ě: 'e', è: 'e', ī: 'i', í: 'i', ǐ: 'i', ì: 'i', ō: 'o', ó: 'o', ǒ: 'o', ò: 'o', ū: 'u', ú: 'u', ǔ: 'u', ù: 'u', ǖ: 'v', ǘ: 'v', ǚ: 'v', ǜ: 'v', ü: 'v' };
/** 常见词里多音字的读音是定的：模型标的读音和这里不一样就按这里的（12-20 线上：「弹嫩」的「弹」被标成 dàn） */
export const WORD_READINGS = {
  弹性: ['弹', 'tán'], 弹力: ['弹', 'tán'], 弹嫩: ['弹', 'tán'], 弹润: ['弹', 'tán'], Q弹: ['弹', 'tán'], 弹滑: ['弹', 'tán'], 子弹: ['弹', 'dàn'],
  重新: ['重', 'chóng'], 重复: ['重', 'chóng'], 三重: ['重', 'chóng'], 多重: ['重', 'chóng'], 双重: ['重', 'chóng'], 五重: ['重', 'chóng'], 重要: ['重', 'zhòng'], 重量: ['重', 'zhòng'],
  相信: ['相', 'xiāng'], 相扣: ['相', 'xiāng'], 互相: ['相', 'xiāng'], 照相: ['相', 'xiàng'], 长期: ['长', 'cháng'], 长大: ['长', 'zhǎng'], 成长: ['长', 'zhǎng'],
  还是: ['还', 'hái'], 还有: ['还', 'hái'], 退还: ['还', 'huán'], 一行: ['行', 'háng'], 这行: ['行', 'háng'], 银行: ['行', 'háng'], 行业: ['行', 'háng'], 不行: ['行', 'xíng'],
  没有: ['没', 'méi'], 种草: ['种', 'zhòng'], 这种: ['种', 'zhǒng'], 种类: ['种', 'zhǒng'], 发现: ['发', 'fā'], 头发: ['发', 'fà'], 薄荷: ['薄', 'bò'], 轻薄: ['薄', 'báo'],
};
export function wordReading(char, context) {
  for (const [w, [c, py]] of Object.entries(WORD_READINGS)) if (c === char && String(context || '').includes(w)) return py;
  return null;
}
export function validReading(char, pinyin) {
  const ok = POLY_READINGS[char];
  if (!ok) return true;
  const base = String(pinyin || '').toLowerCase().replace(/[āáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜü]/g, (c) => TONE[c]).replace(/[^a-z]/g, '');
  return ok.includes(base);
}
/** 稿子里每一处高风险多音字：{ n, char, context }，context 是它和前后各一个字（在稿子里原样出现，用来定位） */
export function polyphoneSpots(text) {
  const t = [...String(text || '')];
  const out = [];
  const word = (c) => c && !/[\s\p{P}\p{S}]/u.test(c);
  t.forEach((c, i) => {
    if (!POLYPHONES.has(c)) return;
    const ctx = `${word(t[i - 1]) ? t[i - 1] : ''}${c}${word(t[i + 1]) ? t[i + 1] : ''}`;
    out.push({ n: out.length + 1, char: c, context: ctx });
  });
  return out.slice(0, 30);
}

/**
 * 口播读音提示（2026-12-18 用户定：写成拼音，视频模型照着念）：LLM 挑出这段稿子容易念错的地方
 * （多音字 / 阿拉伯数字 / 百分号 / 英文缩写）给出带声调的拼音，拼成一行加在提示词最后；口播稿原文不动（字幕照原文）。
 * 每段只问一次（缓存在这一段的任务状态里）；没开 / 出错就不加。
 */
export async function speechReadingLine(S, ctx, seg, text, st, save) {
  if (S.cfg.videoPrompt?.speechReading === false || !String(text || '').trim()) return '';
  st.reading = st.reading || {};
  const k = sha(text);
  if (st.reading[k] !== undefined) return st.reading[k];
  let line = '';
  try {
    // 代码先找出高风险多音字（逐处点名，模型每一处都必须给读音，不会漏），数字 / 符号 / 英文缩写仍由模型自己挑
    const poly = polyphoneSpots(text);
    const r = await S.llm(ctx, 'speechReading', { text, polyphones: poly.map((x) => ({ n: x.n, char: x.char, context: x.context })) }, { model: S.cfg.llm.models.script, label: `第 ${seg.idx + 1} 段读音提示` });
    const charOf = new Map(poly.map((x) => [x.n, x.char]));
    const bad = (r?.chars || []).filter((x) => x && String(x.pinyin || '').trim() && !validReading(charOf.get(Number(x.n)), x.pinyin));
    if (bad.length) ctx.warn(`第 ${seg.idx + 1} 段读音提示里有标错的，不用：${bad.map((x) => `「${charOf.get(Number(x.n)) || ''}」标成 ${x.pinyin}`).join('、')}`);
    const byN = new Map((r?.chars || []).filter((x) => x && String(x.pinyin || '').trim() && validReading(charOf.get(Number(x.n)), x.pinyin)).map((x) => [Number(x.n), String(x.pinyin).trim()]));
    // 常见词按词定读音（覆盖模型标的；词表里的多音字就算模型没给也补上）
    for (const x of poly) {
      const wr = wordReading(x.char, text.slice(Math.max(0, text.indexOf(x.context) - 1), text.indexOf(x.context) + x.context.length + 1));
      if (wr && byN.get(x.n) !== wr) { if (byN.has(x.n)) ctx.log(`第 ${seg.idx + 1} 段读音按常用词改正：「${x.context}」的「${x.char}」念 ${wr}（模型标的是 ${byN.get(x.n)}）`); byN.set(x.n, wr); }
    }
    const polyItems = poly.filter((x) => byN.has(x.n)).map((x) => `「${x.context}」的「${x.char}」念 ${byN.get(x.n)}`);
    const missed = poly.filter((x) => !byN.has(x.n));
    if (missed.length) ctx.warn(`第 ${seg.idx + 1} 段这几处多音字模型没给读音：${missed.map((x) => `「${x.context}」`).join('、')}`);
    const items = (r?.items || []).filter((x) => x && String(x.text || '').trim() && String(x.pinyin || '').trim() && text.includes(String(x.text)) && /[0-9A-Za-z%％‰°＋+＆&@]/.test(String(x.text))).slice(0, 12) // 模型自己挑的只留数字 / 符号 / 英文（多音字走上面点名的清单，常用词不标）
      .map((x) => `「${String(x.text)}」念 ${String(x.pinyin).trim()}`);
    const all = [...polyItems, ...items];
    if (all.length) line = `读音（按拼音念）：${all.join('；')}。`;
    ctx.log(line ? `第 ${seg.idx + 1} 段${line}` : `第 ${seg.idx + 1} 段没有容易念错的地方`);
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
    ctx.warn(`第 ${seg.idx + 1} 段读音提示没做成，不加：${e.message}`);
  }
  st.reading[k] = line;
  save();
  return line;
}

export const SCENE_PLATE_PROMPT = '这是一张短视频的室内画面。把画面中的人物、字幕和所有文字都去掉，被人物和文字挡住的地方按周围的墙面、家具和陈设自然补全，得到一张空的室内场景照片；机位、构图、透视、光线、色调和陈设保持原样，写实摄影质感。';
/** 背景参考图：第 1 段的一帧 → 去人去字的空房间（Seedream 图片编辑，约 0.25 元）；没开 / 失败就直接用那一帧 */
async function makeScenePlate(S, ctx, p, frameKey) {
  if (S.cfg.video?.scenePlate === false || !S.providers.image?.edit) return frameKey;
  const dir = S.tmpDir('plate');
  try {
    S.precheck(p, 0.25, '背景参考图');
    const src = p.storyboard?.source || {};
    const vertical = (src.height || 1920) >= (src.width || 1080);
    const r = await S.providers.image.edit({ prompt: SCENE_PLATE_PROMPT, images: [{ url: await S.dataUrlOfKey(frameKey, dir), key: frameKey }], localFiles: [await S.localCopy(frameKey, dir)], size: vertical ? '1440x2560' : '2560x1440' });
    S.recordCost(ctx, r.cost, { kind: 'image', note: '背景参考图（去人去字）', label: '背景参考图' });
    const key = `${S.keyPrefix(p.account_id, p.id)}/scene_plate_${sha(frameKey)}.jpg`;
    await S.putBuffer(key, r.buffer);
    ctx.log('用第 1 段的画面做好了背景参考图（去掉了人物和字幕），其余段都按它换背景');
    return key;
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
    ctx.warn(`背景参考图没做成，直接用第 1 段的画面：${e.message}`);
    return frameKey;
  } finally { S.rmTmp(dir); }
}

/** 选了配音的口播作品：把这段要说的那几句配音剪出来存好，给视频模型当音色参考（@音频1）；最长 15 秒 */
async function speechVoiceRef(S, ctx, p, seg, speech, dir) {
  try {
    const sc = latestScript(S, p.id);
    const track = await ensureVoiceTrack(S, p, sc, dir);
    if (!track || !speech.lines.length) return null;
    const a = Math.max(0, speech.lines[0].start);
    const len = Math.max(1, Math.min(15, speech.end - a));
    // mp3：HappyWan 的参考音频只认 mp3 / wav（m4a 会 InvalidParameter Unsupported audio format）；参考音频至少 2 秒
    const key = `${S.keyPrefix(p.account_id, p.id)}/voice/ref_seg${seg.idx}_${sha(`${track.key}|${a}|${len}`)}.mp3`;
    if (!(await S.storage.exists(key).catch(() => false))) await S.putFile(key, await sliceAudio(track.file, a, Math.max(2, len), join(dir, `ref_${seg.idx}.mp3`)));
    return await S.modelUrl(key);
  } catch (e) { ctx.warn(`第 ${seg.idx + 1} 段配音参考没准备好，按原视频的声音做：${e.message}`); return null; }
}

/** 片尾续拍的提示词（固定模板；不用否定句，D83）：从首帧往后自然延续，只做原地小动作；字幕 / 花字照首帧的样式 */
export function tailPrompt({ subs = [], textMode = 'overlay', speech = '', voiceover = false } = {}) {
  // 无字版（plan）：字由系统加，续拍这截画面里也不能有字（12-20 线上：片尾续拍自己画了大字幕）
  if (speech) return `画面从首帧自然延续：人物保持首帧的姿态和神态，${voiceover ? '嘴唇自然闭合，画外的旁白把这段话念完：' : '对着镜头把口播稿说完：'}"${speech}"${textMode === 'plan' ? '。画面里只有人物、手里的产品和背景，不加任何字幕、花字、标签、箭头和贴纸。' : '，若有字幕和花字，根据口播稿的内容同步更改字幕和花字，不要乱码。'}镜头固定，背景、服装和产品外观与首帧一致。`;
  const lines = ['画面从首帧自然延续：人物在原地保持当前姿态，只做轻微自然的小动作（眨眼、微笑、轻微点头、手部小幅调整、对着镜头自然说话），镜头固定，背景、服装和产品外观与首帧一致，动作幅度小。'];
  if (textMode === 'model') lines.push(`文字：${modelTextPrompt([], { subs, styleRef: '首帧' })}`);
  else lines.push('全片画幅保持干净，画面上缘、中部与下缘均为连续场景延伸，纯实拍质感。');
  return lines.join('\n');
}

/** 续拍用哪个引擎：优先 HappyWan（实测首帧续拍效果好），其次主引擎（如果支持首帧） */
function tailEngine(S) {
  const hw = S.providers.video.get?.('happywan');
  if (hw?.supportsFirstFrame) return hw;
  const pri = S.providers.video.primary;
  return pri?.supportsFirstFrame ? pri : null;
}

/**
 * 片尾续拍（segments.kind='tail'，2026-12-17）：口播比能用的原片长，多出来的从上一段成片的尾帧往后续拍。
 * 没有参考视频，只给首帧；每截 ≤5 秒（tailChunks），生成整秒、合成时剪到需要的长度。
 * 和普通段一样：扣费 / 失败退还 / 自动检查 / 对口型 / 客户可以单段重做。
 */
/**
 * 卡点变装整条一次生成（2026-12-18 D94）：一次提交、一个候选；提示词和参考图见 outfit-whole.wholeOutfitRequest。
 * 不交给 skill 改写（提示词就是验收过的写法），出片后逐套核对衣服、换错的自动补一次（refineOutfit，D106），效果由客户在制作页看整条，不满意点「重做」。
 */
/**
 * 整条一次生成（卡点变装 D94 / 商品换物 D100 共用）：提交一次 → 轮询 → 下载存好 → （可选）自动检查 → 这一段就绪。
 * build() 返回 { prompt, images, videoKey?, note, record? }：videoKey 是交给模型的参考视频（默认这一段的原片片段）；
 * check(localFile, cand) 返回检查结果，不给就不检查；
 * refine({ file, base, engine, st, save }) 出片后核对并补好（卡点变装 D106），返回 { file?, qc? }，可以中途 yield 等补换的那一截。
 */
async function renderWhole(S, ctx, p, seg, dir, { resolution, quality, fail, label, build, check = null, refine = null, summary = '' }) {
  const engine = S.providers.video.get?.('happywan') || S.providers.video.primary;
  const st = ctx.getStep('whole') || { round: Math.max(-1, ...candRows(S, seg.id, quality).map((c) => c.round)) + 1, candId: null };
  const save = () => ctx.setStep('whole', st);
  save();
  setSeg(S, seg.id, { status: 'rendering', error: null });
  S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
  const gen = Math.max(2, Math.min(45, Math.ceil(seg.duration - 0.05)));
  if (!st.candId) {
    if (S.project(p.id).settings.paused) { setSeg(S, seg.id, { status: 'paused' }); ctx.waitFor('paused'); }
    let req;
    try { req = await build(engine); } catch (e) { if (e?.code !== ERR.INSUFFICIENT_CREDITS && e?.code !== ERR.CREDIT_CAP) fail(e.message); throw e; }
    const yuan = engine.estimateYuan(gen, resolution);
    try { S.precheck(p, yuan, '整条视频'); }
    catch (e) {
      if (e.code === ERR.INSUFFICIENT_CREDITS) { setSeg(S, seg.id, { status: 'waiting_credits' }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); throw e; }
      fail(e.message); throw new NonRetryableError(e.code, e.message);
    }
    const cid = newId('cand');
    S.db.run('INSERT INTO candidates(id,segment_id,project_id,round,slot,provider,status,created_at,updated_at,quality,source_candidate_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)', cid, seg.id, p.id, st.round, 0, engine.name, 'queued', now(), now(), quality, null);
    const refKey = req.videoKey || seg.clip_key;
    const videoUrl = await S.modelUrl(refKey);
    const localVideo = S.storage.kind === 'local' ? S.storage.pathOf(refKey) : null;
    const r = await engine.submit({ prompt: req.prompt, videoUrl, images: req.images, resolution, durationSec: gen, meta: { localVideo, segmentIndex: seg.idx, durationSec: gen, slot: 0, round: 0 } });
    const charge = S.recordCost(ctx, { provider: engine.name, model: engine.label, yuan, usage: { seconds: gen, resolution } }, { kind: 'video', note: `整条生成 r${st.round}`, label });
    setCand(S, cid, { status: 'running', remote_task_id: r.taskId, cost_id: charge?.costId || null, cost_yuan: yuan, request: { engine: engine.name, prompt: req.prompt, images: req.images.length, durationSec: gen, resolution, whole: true, ...(req.record || {}) } });
    { const lm = S.project(p.id).look_map; if (lm && !lm.lockedAt) S.updateProject(p.id, { look_map: { ...lm, lockedAt: now() } }); }
    st.candId = cid; save();
    ctx.log(`整条视频已开始生成（${gen} 秒，${req.note}）`);
  }
  const c = candRows(S, seg.id, quality).find((x) => x.id === st.candId);
  const eng = (c.provider && S.providers.video.get(c.provider)) || engine;
  const r = st.saved ? { status: 'succeeded', usage: st.usage } : await eng.poll(c.remote_task_id); // 已经存好、在等补换那一截：不再问上游
  if (r.status !== 'succeeded' && r.status !== 'failed') {
    ctx.progress(0.4, '整条视频生成中');
    ctx.yield(S.cfg.providerMode === 'mock' ? 600 : 20000, '整条视频生成中');
  }
  if (r.status === 'failed') {
    S.refundCost(ctx, c.cost_id, eng.refundRatioOnFailure?.(r.error) ?? 1, '整条视频没生成出来');
    setCand(S, c.id, { status: 'failed', error: r.error?.message || '生成失败', request: { ...(c.request || {}), upstreamError: { code: r.error?.code || '', message: String(r.error?.message || '').slice(0, 800) } } });
    fail('整条视频没生成出来，积分已退回；可以点「重做这段」再试');
    throw new AppError(ERR.PROVIDER_ERROR, `整条生成失败：${r.error?.message || ''}`);
  }
  const base = `${S.keyPrefix(p.account_id, p.id)}/render/whole${seg.idx ? `_s${seg.idx}` : ''}_r${st.round}`;
  let local = join(dir, `${c.id}.mp4`); let videoKey = `${base}.mp4`;
  if (st.saved) await S.storage.download(videoKey, local);
  else {
    writeFileSync(local, await fetchBuffer(r.videoUrl));
    await S.putFile(videoKey, local);
    st.saved = true; st.usage = r.usage || null; save();
  }
  let refined = null;
  if (refine) {
    try { refined = await refine({ file: local, base, engine: eng, st, save }); }
    catch (e) {
      if (e instanceof YieldSignal || e instanceof WaitSignal) throw e;
      ctx.warn(`每套衣服没核对完，先用这一版：${e.message}`);
      if (st.fix?.bad?.length) refined = { qc: { score: 0.5, issues: ['有衣服没换对'], summary: '有衣服没换对' } };
    }
    if (refined?.file) { local = refined.file; videoKey = `${base}_fix.mp4`; await S.putFile(videoKey, local); }
  }
  const lf = await lastFrame(local, join(dir, `${c.id}_last.jpg`));
  await S.putFile(`${base}_last.jpg`, lf);
  const th = await extractFrame(local, Math.min(5, seg.duration / 2), join(dir, `${c.id}_thumb.jpg`), { width: 360 });
  await S.putFile(`${base}_thumb.jpg`, th);
  let qc = refined?.qc || { score: 1, issues: [], summary };
  if (check) {
    ctx.progress(0.7, '整条视频生成好了，正在自动检查');
    try { qc = await check(local, c); }
    catch (e) {
      if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
      ctx.warn(`自动检查没完成（交给你判断）：${e.message}`); qc = { score: 0.6, issues: [], summary: '自动检查没完成，请你看一下' };
    }
  }
  setCand(S, c.id, { status: 'succeeded', video_key: videoKey, last_frame_key: `${base}_last.jpg`, thumb_key: `${base}_thumb.jpg`, qc, score: qc.score, request: { ...(c.request || {}), usage: r.usage || null, ...(st.fix ? { fix: { bad: st.fix.bad, start: st.fix.plan?.start, end: st.fix.plan?.end, sec: st.fix.plan?.genSec, prompt: st.fix.prompt, state: st.fix.state } } : {}) } });
  await postprocessCandidate(S, ctx, p, seg, candRows(S, seg.id, quality).find((x) => x.id === c.id), dir);
  setSeg(S, seg.id, { status: 'preview_ready', chosen_candidate_id: c.id, approved: 1, redo: 0, error: null });
  S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
  ctx.log(check ? `整条视频好了（自动检查 ${Math.round(qc.score * 100)} 分：${qc.summary || ''}）` : '整条视频好了');
  return { chosen: c.id, whole: true };
}

/** 卡点变装：参考原片 + 每套一张定妆照（D94） */
function renderWholeOutfit(S, ctx, p, seg, dir, opts) {
  return renderWhole(S, ctx, p, seg, dir, {
    ...opts, label: '整条视频（卡点变装）', summary: '卡点变装整条一次生成（看整条效果，不满意点「重做这段」）',
    build: async () => {
      const req = await wholeOutfitRequest(S, p, seg);
      // 参考视频先擦掉原片标题（合成时系统会照原样加回去，不擦就两行字叠在一起）
      const videoKey = await ensureCleanClip(S, ctx, p, seg);
      return { prompt: [req.prompt, seg.extra_prompt ? `补充要求：${seg.extra_prompt}` : ''].filter(Boolean).join('\n'), images: req.images, note: `${req.images.length} 张定妆照`, videoKey, record: { refKey: videoKey } };
    },
    refine: S.cfg.video.outfitFix === false ? null : (x) => refineOutfit(S, ctx, p, seg, dir, { ...x, resolution: opts.resolution }),
  });
}

/**
 * 卡点变装出片后（D106）：逐套核对 → 换错的那一截单独重做一次、接回去 → 再核对；最后去掉结尾多闪的那一帧。
 * 只重做一次，费用平台承担（12-14 定的「默认不自动重做」是不想替客户花积分，这里不扣）；补不好就用错得少的那一版，并提示客户。
 */
async function refineOutfit(S, ctx, p, seg, dir, { file, base, engine, st, save, resolution }) {
  const { apps, used, images } = await wholeOutfitRequest(S, p, seg);
  const names = used.map((x) => x.outfit); const total = seg.duration;
  const nth = (ids) => ids.map((i) => `第 ${apps[i].lookId} 套「${names[apps[i].idx]}」`).join('、');
  const lookFiles = []; for (const x of used) lookFiles.push(await S.localCopy(x.imageKey, dir));
  const check = (f, tag, only = null) => checkOutfits(S, ctx, f, dir, { apps, names, lookFiles, total, only, tag });
  let out = null; let bad = st.fix?.bad;
  if (!bad) {
    ctx.progress(0.7, '整条视频生成好了，正在核对每套衣服');
    bad = await check(file, 'a');
    st.fix = { bad, state: bad.length ? 'found' : 'ok' }; save();
    if (!bad.length) ctx.log(`${apps.length} 套衣服都核对过，没有漏换`);
  }
  if (bad.length && st.fix.state === 'found') {
    const plan = await planFix(file, { apps, bad, total, maxSec: S.cfg.video.outfitFixMaxSec });
    if (!plan) { ctx.warn(`${nth(bad)}没换对，要重做的部分太长，不自动补`); st.fix.state = 'skipped'; save(); }
    else {
      const { prompt, used: pics } = fixPrompt({ parts: plan.parts, genSec: plan.genSec, looks: used });
      const refKey = `${base}_fixref.mp4`;
      try {
        await S.putFile(refKey, await buildFixRef(file, plan, join(dir, 'fixref.mp4')));
        const r = await engine.submit({ prompt, videoUrl: await S.modelUrl(refKey), images: pics.map((i) => images[i]), resolution, durationSec: plan.genSec, meta: { localVideo: S.storage.kind === 'local' ? S.storage.pathOf(refKey) : null, segmentIndex: seg.idx, durationSec: plan.genSec, slot: 0, round: st.round } });
        Object.assign(st.fix, { state: 'running', plan, prompt, taskId: r.taskId, at: now(), errs: 0 }); save();
        ctx.log(`${nth(bad)}没换对，只重做这一截（${plan.genSec} 秒，不扣积分）`);
      } catch (e) { ctx.warn(`${nth(bad)}没换对，补换没提交成功：${e.message}`); st.fix.state = 'failed'; save(); }
    }
  }
  // 这一步里的状态只在等结果时存：接回去以后中途断了，重来会从「等结果」再接一遍，不会重复提交
  if (st.fix.state === 'running') {
    const wait = () => { ctx.progress(0.8, '有衣服没换对，正在单独重做这一小截'); ctx.yield(S.cfg.providerMode === 'mock' ? 600 : 15000, '有衣服没换对，正在单独重做这一小截'); };
    let r;
    try { r = await engine.poll(st.fix.taskId); }
    catch (e) { if (++st.fix.errs > 5) r = { status: 'failed', error: e }; else { save(); wait(); } }
    if (r.status !== 'succeeded' && r.status !== 'failed') {
      if (now() - st.fix.at < 15 * 60e3) wait();
      r = { status: 'failed', error: new Error('等了 15 分钟还没好') };
    }
    if (r.status === 'failed') { ctx.warn(`补换的那一截没生成出来：${r.error?.message || ''}`); st.fix.state = 'failed'; save(); }
    else {
      const { plan } = st.fix;
      S.recordCost(ctx, { provider: engine.name, model: engine.label, yuan: engine.estimateYuan(plan.genSec, resolution), usage: { seconds: plan.genSec, resolution } }, { kind: 'video', note: `补换没换对的衣服 r${st.round}`, label: '补换没换对的衣服', free: true });
      const patch = join(dir, 'fixpatch.mp4'); writeFileSync(patch, await fetchBuffer(r.videoUrl));
      const joined = await spliceFix(file, patch, plan, join(dir, 'fixed.mp4'));
      let left = [];
      try { left = await check(joined, 'b', apps.map((_, i) => i).filter((i) => i >= plan.from && i <= plan.to)); }
      catch (e) { ctx.warn(`补换后没能再核对一遍：${e.message}`); }
      if (left.length < bad.length) { out = joined; bad = left; }
      st.fix.state = left.length ? 'partly' : 'fixed';
      ctx.log(left.length ? `补换后还有没对上的：${nth(left)}` : '没换对的衣服已经补换好');
    }
  }
  const tail = await steadyTail(out || file, apps.at(-1).start, total, join(dir, 'steady.mp4'));
  if (tail) { out = tail; ctx.log('结尾多出来的一下换装去掉了'); }
  const qc = bad.length ? { score: 0.5, issues: [`${nth(bad)}没换对`], summary: '有衣服没换对' } : { score: 1, issues: [], summary: st.fix.state === 'fixed' ? '有衣服没换对，已自动补换并核对' : '每套衣服都核对过' };
  return { file: out, qc };
}

/**
 * 商品换物：参考原片（擦过字）+ 客户人物照片 → 产品图 → 背景图，整条一次生成（D100）。
 * 发给 HappyWan 的图都是公网地址，草稿里的 @图片N 编号和实际发出去的顺序一致；提示词按固定结构直接提交（不交给 skill 改写）。
 */
async function wholeProductRequest(S, ctx, p, seg, dir, engine) {
  const fresh = S.project(p.id);
  const products = await productRefs(S, fresh, dir, 4, seg);
  const prodImgs = await fallbackImages(S, products, null, null);
  const person = await personRefs(S, ctx, fresh, dir);
  const personPhotos = person.portrait && person.mode !== 'none' ? await portraitPhotoUrls(S, person.portrait) : [];
  // 背景：客户选的背景图 > 第 1 大段做出来的新背景（超过 45 秒切成几大段时，各段背景统一）> 按设置（默认相近场景）
  let scene = sceneAsset(S, fresh);
  if (!scene && ctx.payload.sceneKey) scene = { key: ctx.payload.sceneKey, label: '背景参考图（第 1 段的新背景）' };
  const sceneImgs = [];
  if (scene?.key) { try { sceneImgs.push({ url: await S.modelUrl(scene.key), label: scene.label || '背景参考图' }); } catch (_) {} }
  const images = [...personPhotos, ...prodImgs, ...sceneImgs];
  const lab = (i) => engine.refLabel(i);
  const name = fresh.product?.name || '';
  const { slot, follow } = productSlot(name, fresh.industry);
  const textLine = textModeOf(S, fresh) === 'model' ? `文字：${modelTextPrompt(textsInSegment(fresh.settings.textContract || [], seg))}` : '';
  const extra = [fresh.settings.extraAll, sceneImgs.length ? '' : fresh.settings.sceneNote, seg.extra_prompt].filter(Boolean).join('；');
  const prompt = wholeProductPrompt({
    V: engine.videoLabel || '@视频1', name, slot, follow,
    productLabels: prodImgs.map((_, i) => lab(personPhotos.length + i)),
    personLabels: personPhotos.map((_, i) => lab(i)),
    personText: !personPhotos.length && person.mode === 'text' ? person.text : '',
    sceneLabel: sceneImgs.length ? lab(personPhotos.length + prodImgs.length) : '',
    sceneMode: sceneModeOf(S, fresh), textLine, extra,
  });
  // 参考视频：和分段做法一样先擦掉原片的字（系统合成时再照原片加），帧率超 60 的先降下来
  const clean = await ensureMaskedClip(S, ctx, fresh, seg, 'none', dir);
  const videoKey = await ensureModelSafeClip(S, ctx, fresh, seg, clean, dir);
  const note = [`${prodImgs.length} 张产品图`, personPhotos.length ? `${personPhotos.length} 张人物照片` : '', sceneImgs.length ? '1 张背景图' : ''].filter(Boolean).join('、');
  return { prompt, images, videoKey, note, record: { refKey: videoKey, productWhole: true }, person };
}

function renderWholeProduct(S, ctx, p, seg, dir, opts) {
  let person = null;
  return renderWhole(S, ctx, p, seg, dir, {
    ...opts, label: '整条视频（商品换物）',
    build: async (engine) => { const req = await wholeProductRequest(S, ctx, p, seg, dir, engine); person = req.person; return req; },
    // 和分段一样自动检查产品像不像（只提示、不自动重做）；轮询回来时没有现成的人物参考就重新取一次
    check: async (local, c) => runQc(S, ctx, S.project(p.id), c, local, dir, person || await personRefs(S, ctx, S.project(p.id), dir), seg),
  });
}

async function renderTailSegment(S, ctx, p, seg, dir, { resolution, quality, fail }) {
  const n = seg.idx + 1;
  const prev = S.db.get('SELECT s.status, c.last_frame_key k FROM segments s LEFT JOIN candidates c ON c.id=s.chosen_candidate_id WHERE s.project_id=? AND s.idx=?', p.id, seg.idx - 1);
  if (!prev?.k) {
    if (prev && ['pending', 'rendering', 'paused', 'waiting_credits'].includes(prev.status)) ctx.yield(S.cfg.providerMode === 'mock' ? 600 : 10000, '等上一段做好再续拍');
    fail('上一段没做出来，续拍接不上；先把上一段重做好');
    throw new NonRetryableError(ERR.BAD_INPUT, `段 ${n}：上一段没有可用画面，续拍接不上`);
  }
  const engine = tailEngine(S);
  if (!engine) { fail('现在的视频引擎不支持续拍，请联系我们开通'); throw new NonRetryableError(ERR.PROVIDER_CONFIG, '没有支持首帧续拍的视频引擎（需要 HappyWan）'); }
  const st = ctx.getStep('tail') || { round: Math.max(-1, ...candRows(S, seg.id, quality).map((c) => c.round)) + 1, candId: null, retries: 0 };
  const save = () => ctx.setStep('tail', st);
  save();
  setSeg(S, seg.id, { status: 'rendering', error: null });
  S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
  const gen = tailGenSec(seg);
  const pp = S.project(p.id);
  const tmode = textModeOf(S, pp);
  const subs = subsInSegment(latestScript(S, p.id)?.lines, seg);
  // 口播作品：续拍这一截也让人物开口说它那几句（没有参考视频，声音只能靠模型延续首帧的人）
  let speech = null;
  const muted = voiceoverWork(S, pp);
  if (speechByModel(S, pp) && !muted) { try { speech = speechOfSegment(S, p, seg); } catch (e) { fail(e.message); throw e; } }
  const reading = speech?.text && !st.candId ? await speechReadingLine(S, ctx, seg, speech.text, st, save) : (st.reading?.[sha(speech?.text || '')] || '');
  const prompt = [tailPrompt({ subs, textMode: tmode, speech: speech?.text || '', voiceover: muted || speakerOf(pp.storyboard, seg, { videoType: pp.settings?.videoType }) === 'off' }), reading, seg.extra_prompt ? `补充要求：${seg.extra_prompt}` : ''].filter(Boolean).join('\n');
  // 1. 提交（同一轮只提交一次：让出 worker 再回来接着轮询）
  if (!st.candId) {
    // 全部暂停：还没提交的片尾续拍也停住（12-20 线上：暂停后片尾续拍照样提交了）
    if (S.project(p.id).settings.paused) { setSeg(S, seg.id, { status: 'paused' }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); ctx.waitFor('paused'); }
    const yuan = engine.estimateYuan(gen, resolution);
    try { S.precheck(p, yuan, `片尾续拍第 ${n} 段`); }
    catch (e) {
      if (e.code === ERR.INSUFFICIENT_CREDITS) { setSeg(S, seg.id, { status: 'waiting_credits' }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); throw e; }
      fail(e.message); throw new NonRetryableError(e.code, e.message);
    }
    const cid = newId('cand');
    S.db.run('INSERT INTO candidates(id,segment_id,project_id,round,slot,provider,status,created_at,updated_at,quality,source_candidate_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)', cid, seg.id, p.id, st.round, 0, engine.name, 'queued', now(), now(), quality, null);
    const firstFrameUrl = await S.modelUrl(prev.k);
    const localFirstFrame = S.storage.kind === 'local' ? S.storage.pathOf(prev.k) : null;
    const r = await engine.submit({ prompt, firstFrameUrl, durationSec: gen, resolution, meta: { localFirstFrame, segmentIndex: seg.idx, durationSec: gen } });
    const charge = S.recordCost(ctx, { provider: engine.name, model: engine.label, yuan, usage: { seconds: gen, resolution } }, { kind: 'video', note: `片尾续拍 段${n} r${st.round}`, label: `第 ${n} 段（片尾续拍）` });
    setCand(S, cid, { status: 'running', remote_task_id: r.taskId, cost_id: charge?.costId || null, cost_yuan: yuan, request: { engine: engine.name, prompt, draftPrompt: prompt, firstFrameKey: prev.k, durationSec: gen, resolution, tail: true } });
    st.candId = cid; save();
    ctx.log(`第 ${n} 段（片尾续拍 ${seg.duration.toFixed(1)} 秒）已开始生成`);
  }
  // 2. 轮询
  const c = candRows(S, seg.id, quality).find((x) => x.id === st.candId);
  const r = await engine.poll(c.remote_task_id);
  if (r.status !== 'succeeded' && r.status !== 'failed') {
    ctx.progress(0.4, `第 ${n} 段（片尾续拍）生成中`);
    ctx.yield(S.cfg.providerMode === 'mock' ? 600 : 15000, `第 ${n} 段续拍中`);
  }
  if (r.status === 'failed') {
    S.refundCost(ctx, c.cost_id, engine.refundRatioOnFailure?.(r.error) ?? 1, `第 ${n} 段续拍没生成出来`);
    setCand(S, c.id, { status: 'failed', error: r.error?.message || '生成失败', request: { ...(c.request || {}), upstreamError: { code: r.error?.code || '', message: String(r.error?.message || '').slice(0, 800) } } });
    fail('片尾续拍这一截没生成出来，积分已退回；可以单独重做这一截');
    throw new AppError(ERR.PROVIDER_ERROR, `段 ${n} 续拍失败：${r.error?.message || ''}`);
  }
  const base = `${S.keyPrefix(p.account_id, p.id)}/render/seg${seg.idx}_tail_r${st.round}`;
  const local = join(dir, `${c.id}.mp4`);
  writeFileSync(local, await fetchBuffer(r.videoUrl));
  await S.putFile(`${base}.mp4`, local);
  const lf = await lastFrame(local, join(dir, `${c.id}_last.jpg`));
  await S.putFile(`${base}_last.jpg`, lf);
  const th = await extractFrame(local, 0.5, join(dir, `${c.id}_thumb.jpg`), { width: 360 });
  await S.putFile(`${base}_thumb.jpg`, th);
  const person = await personRefs(S, ctx, p, dir);
  let qc;
  try { qc = await runQc(S, ctx, p, c, local, dir, person, seg); }
  catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
    ctx.warn(`续拍自动检查没完成（交给你判断）：${e.message}`); qc = { score: 0.6, issues: [], summary: '自动检查没完成，请你看一下' };
  }
  qc = await speechAudioCheck(S, ctx, p, seg, `${base}.mp4`, local, speech, qc);
  setCand(S, c.id, { status: 'succeeded', video_key: `${base}.mp4`, last_frame_key: `${base}_last.jpg`, thumb_key: `${base}_thumb.jpg`, qc, score: qc.score });
  // 续拍越接越容易走样：检查不合格（变形 / 和上一截对不上）就换一次重来，最多再做 2 次；还不行交给客户
  if ((qc.hardFail || qc.score < S.cfg.qc.passScore) && (st.retries || 0) < 2) {
    st.retries = (st.retries || 0) + 1; st.round += 1; st.candId = null; save();
    ctx.warn(`第 ${n} 段（片尾续拍）自动检查 ${Math.round(qc.score * 100)} 分，换一次重做（第 ${st.retries} 次）`);
    ctx.yield(S.cfg.providerMode === 'mock' ? 200 : 2000, `第 ${n} 段续拍重做`);
  }
  // 几次里挑分最高的一版
  const pick = candRows(S, seg.id, quality).filter((x) => x.status === 'succeeded').sort((a, b) => (b.score || 0) - (a.score || 0))[0];
  await postprocessCandidate(S, ctx, p, seg, pick, dir);
  setSeg(S, seg.id, { status: 'preview_ready', chosen_candidate_id: pick.id, approved: 1, redo: 0, error: null });
  ctx.log(`第 ${n} 段（片尾续拍）已就绪（自动检查 ${Math.round((pick.score || 0) * 100)} 分）`);
  S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
  return { chosen: pick.id, score: pick.score, tail: true };
}

/** 一段视频的生成任务：每段直接出成片用的画面（不再有小样 → 高清两跑） */
export function renderSegmentHandler(S) {
  const pass = S.cfg.qc.passScore;
  return {
    concurrency: Math.max(1, S.cfg.video?.segmentConcurrency || 3),
    async run(ctx) {
      // 旧队列里可能还留着「升清晰度」的任务：已经不需要了，直接跳过（兼容，不报错）
      if (ctx.payload.quality === 'final') return { skipped: true, reason: '旧任务：每段已直出成片画面，不再需要' };
      const p = S.project(ctx.payload.projectId);
      let seg = segRow(S, ctx.payload.segmentId);
      if (!seg) throw new NonRetryableError(ERR.BAD_INPUT, '这一段不存在');
      // 清晰度只有一个：每段按 segmentResolution 直出；DB 里的 quality 仍记 'preview'（不做数据迁移）
      const quality = 'preview';
      const resolution = S.cfg.video.segmentResolution;
      const n = seg.idx + 1;
      const dir = S.tmpDir('seg');
      const fail = (msg) => { setSeg(S, seg.id, { status: 'failed', error: msg }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); };
      try {
        // 人工挑选后恢复
        if (ctx.payload.picked) {
          const c = candRows(S, seg.id).find((x) => x.id === ctx.payload.picked);
          if (!c) throw new NonRetryableError(ERR.BAD_INPUT, '这一版不存在');
          await postprocessCandidate(S, ctx, p, seg, c, dir);
          setSeg(S, seg.id, { status: 'preview_ready', chosen_candidate_id: c.id, approved: 1, redo: 0, error: null });
          S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
          return { chosen: c.id, manual: true };
        }
        // 口播作品：等配音把每句的时间排好（timeline.final）再生成。否则一句话会按估算时间归到前一段、
        // 配音好了又按实际时间归到后一段，被说两遍（2026-12-18 真机：第 1、2 段都说了「到广州第一个月……」）
        if (speechByModel(S, p) && !S.project(p.id).storyboard?.timeline?.final) {
          setSeg(S, seg.id, { status: 'pending' });
          ctx.yield(S.cfg.providerMode === 'mock' ? 300 : 5000, '等配音把每句的时间排好');
        }
        if (seg.kind === 'tail') return await renderTailSegment(S, ctx, p, seg, dir, { resolution, quality, fail });
        // 卡点变装：整条一次生成（参考原片 + 每套一张定妆照）
        if (S.project(p.id).storyboard?.outfitWhole) return await renderWholeOutfit(S, ctx, S.project(p.id), seg, dir, { resolution, quality, fail });
        // 商品换物：整条（超过 45 秒是每一大段）一次生成（D100）
        if (S.project(p.id).storyboard?.productWhole) return await renderWholeProduct(S, ctx, S.project(p.id), seg, dir, { resolution, quality, fail });
        // 口播作品（2026-12-18）：让人物照原片开口说新稿子，直接用能「按提示词说话、声音照参考视频」的 HappyWan
        const speechMode = speechByModel(S, p);
        const hwSpeech = speechMode && S.providers.video.get?.('happywan')?.supportsSpeech ? S.providers.video.get('happywan') : null;
        // 参考视频不到 4 秒（卡点变装的短段 / 参考窗口）：Seedance 的视频编辑要求参考 4~30 秒（12-18 真机 400 TaskTypeConstraint），直接用 HappyWan（最短 2 秒）
        const clipLen = seg.ref_start != null && seg.ref_end != null ? seg.ref_end - seg.ref_start : seg.duration;
        const hwShort = clipLen < 4 - 0.01 ? S.providers.video.get?.('happywan') : null;
        const engine0 = (ctx.payload.engine && S.providers.video.get(ctx.payload.engine)) || hwSpeech || hwShort || S.providers.video.primary;
        // 引擎在生成过程中可能被换掉（真人素材被拒 → 改投 HappyWan），所以用 let
        let engine = engine0;
        let fellBack = false;
        const products = await productRefs(S, p, dir, 4, seg);
        const lookPlan = segmentLookPlan(S, p, seg);
        const segName = (lookPlan ? segmentProductName(S, p, seg) : p.product?.name) || '产品';
        let person = await personRefs(S, ctx, p, dir);
        let scene = await sceneRef(S, p, dir); // 客户选的背景参考图（没选 = 换成相近场景 / 保留原背景）
        // 各段同时生成时：客户没给背景图、背景要换成相近场景 → 拿第 1 段做出来的画面当背景参考，各段背景才一致
        if (!scene && ctx.payload.sceneKey) { try { scene = { key: ctx.payload.sceneKey, url: await S.dataUrlOfKey(ctx.payload.sceneKey, dir), label: '背景参考图（第 1 段的新背景）' }; } catch (_) {} }
        // 被判真人时要不要打码：换人的段照旧打码；保留原视频人物的段，有兜底引擎就不打码直接换引擎
        const canMask = () => person.mode !== 'none' || fellBack || !privacyFallback(S, engine);
        const N = Math.max(1, ctx.payload.candidates || S.cfg.video.candidates);
        const maxRounds = S.cfg.qc.maxRerender;
        const st = ctx.getStep('state') || { round: ctx.payload.startRound ?? (Math.max(-1, ...candRows(S, seg.id, quality).map((c) => c.round)) + 1), firstRound: null, maskLevel: MASK_LEVELS.indexOf(ctx.payload.mask || 'none'), personMode: null };
        if (st.firstRound === null) st.firstRound = st.round;
        const save = () => ctx.setStep('state', st);
        save(); // 先落盘：让出 worker 再回来时要接着同一轮轮询，不能另起一轮（否则会重复提交、重复扣积分）
        // 名额满了（同时最多做 N 段）的段：保持「排队中」，不在「制作中 / 还没开始」之间来回跳（2026-12-20 用户反馈）
        {
          const capN = Math.max(1, S.cfg.video?.segmentConcurrency || 3);
          const mine = S.db.get("SELECT COUNT(*) n FROM candidates WHERE segment_id=? AND status='running'", seg.id).n;
          const others = S.db.get("SELECT COUNT(DISTINCT segment_id) n FROM candidates WHERE project_id=? AND status='running' AND segment_id!=?", p.id, seg.id).n;
          setSeg(S, seg.id, { status: !mine && others >= capN ? 'pending' : 'rendering', error: null });
        }
        if (st.personMode === 'text' && person.mode === 'asset') person = { ...person, mode: 'text', images: [] };
        let relayKey = ctx.payload.relayKey || null;
        if (relayKey && outfitBreakBefore(S, p, seg)) { relayKey = null; ctx.log(`第 ${n} 段开头换了一套衣服，不接上一段的末帧`); }
        const relay = relayKey ? { url: await S.dataUrlOfKey(relayKey, dir), label: '上一段末帧' } : null;
        // 这一段要说的话（口播作品）：按句子开口时间归段；生成时长至少要够把这些话说完
        let speech = null;
        // 画外旁白（D107）：旁白由系统配音，这一段只要画面，不让视频模型念
        const mute = speechMode && voiceoverWork(S, S.project(p.id));
        if (mute) speech = { text: '', lines: [], end: seg.end };
        else if (speechMode) { try { speech = speechOfSegment(S, p, seg); } catch (e) { fail(e.message); throw e; } }
        // 参考窗口（短段，见 analyze.refWindow）：按窗口长度生成，出片后剪回这一段
        const winLen = seg.ref_start != null && seg.ref_end != null ? seg.ref_end - seg.ref_start : null;
        // 旁白作品：两头要重做叠化的，各多生成半个叠化的长度
        const genSec = speech?.text ? Math.max(seg.duration, speech.end - seg.start + 0.3)
          : mute && !(winLen > seg.duration) ? Math.max(S.cfg.video?.minGenSec ?? 2, shotGenSec(S.project(p.id).storyboard, S.db.all('SELECT id, start, end, kind FROM segments WHERE project_id=? ORDER BY idx', p.id), seg)) : (winLen || seg.duration);
        // 口播作品（D95，照 12-19 珠宝口播 v2 / v4 / v5）：每段一次规划字幕花字 / 产品怎么换；全作品一次具体写出相近背景；
        // 换人物有说话视频就把视频当 @视频2，只有照片先出一张定妆照当 @图片1
        let sp = null;
        if (speechMode && (speech?.text || mute) && (engine0.name === 'happywan' || S.cfg.providerMode === 'mock')) {
          const prod = (lookPlan ? segmentProducts(S, p, seg)[0] : null) || (p.product?.name ? p.product : null);
          const sceneMode = sceneModeOf(S, S.project(p.id));
          const scJob = !scene && sceneMode === 'similar' ? speechScene(S, ctx, p, dir) : Promise.resolve({ scene: '', parts: [] }); // 和段规划一起起头，不排队
          scJob.catch(() => {});
          const plan = await speechSegPlan(S, ctx, p, seg, speech.text, dir, { product: prod, mute });
          // 原片这一段没在展示商品：新片这一段也不加（D107；12-25 护肤那条，扩音器、空着的手都被换成了产品）
          const noShow = plan.productShown === false;
          // 已经提交、只是来查进度的：不再重复说一遍
          const fresh = !S.db.get("SELECT id FROM candidates WHERE segment_id=? AND status='running'", seg.id);
          if (fresh && noShow && prod?.name) ctx.log(`第 ${n} 段原片没有展示产品，这一段的画面里也不加「${prod.name}」`);
          const shown = noShow ? null : prod;
          const sc = await scJob;
          const scenes = segScenes(sc.parts, seg.ref_start ?? seg.start, seg.ref_end ?? seg.end);
          const sceneText = scenes[0]?.scene || sc.scene || '';
          const voiceover = mute || speakerOf(S.project(p.id).storyboard, seg, { videoType: S.project(p.id).settings?.videoType }) === 'off';
          if (fresh && voiceover) ctx.log(`第 ${n} 段是画外旁白：人物不开口`);
          const per = await speechPersonRefs(S, ctx, p, seg, dir, { product: shown, plan, scene: sceneText, scenes, voiceover, shotwise: mute });
          sp = { prod: shown, noShow, plan, sceneMode, sceneText, scenes, voiceover, per };
        }
        // 声音：客户选了配音 → 这段配音当音色参考（@音频1）；人物有说话视频 → 视频里的声音当音色参考；都没有 → 照原视频的声音
        const voiceRefUrl = speech?.text && voiceChosen(S.project(p.id)) ? await speechVoiceRef(S, ctx, p, seg, speech, dir) : mute ? null : (sp?.per?.voiceUrl || null);

        for (;;) {
          ctx.checkCancel();
          const roundNo = st.round;
          let cands = candRows(S, seg.id, quality).filter((c) => c.round === roundNo);
          for (let slot = cands.length; slot < N; slot++) {
            S.db.run('INSERT INTO candidates(id,segment_id,project_id,round,slot,provider,status,created_at,updated_at,quality,source_candidate_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)', newId('cand'), seg.id, p.id, roundNo, slot, engine.name, 'queued', now(), now(), quality, null);
          }
          cands = candRows(S, seg.id, quality).filter((c) => c.round === roundNo);
          S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });

          // 1. 提交
          for (const c of cands.filter((x) => x.status === 'queued')) {
            // 全部暂停：已经提交的照常做完；新的不再提交
            if (S.project(p.id).settings.paused) { setSeg(S, seg.id, { status: 'paused' }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); ctx.waitFor('paused'); }
            for (;;) {
              const mask = MASK_LEVELS[st.maskLevel];
              const baseRefKey = await ensureMaskedClip(S, ctx, p, seg, mask, dir);
              // 参考视频帧率必须 ≤60（Seedance 2.5 硬限制），否则 400 InvalidParameter
              const refKey = await ensureModelSafeClip(S, ctx, p, seg, mute ? await muteClip(S, ctx, seg, baseRefKey, dir, genSec) : baseRefKey, dir);
              const videoUrl = await S.modelUrl(refKey);
              // 主引擎吃 dataURL；被真人拒收改投 HappyWan 后参考图要换成公网可访问地址（否则 HappyWan 拉不到图）
              // HappyWan（兜底改投的，或口播作品直接用的）要公网地址
              const viaUrl = engine !== engine0 || engine === hwSpeech || engine === hwShort || engine.name === 'happywan'; // 用 HappyWan 一律发公网地址 + 人物照片（它是主引擎时也一样）
              // HappyWan 收真人照片：客户指定了人物（我的人物）就把照片直接发过去换人（12-18：以前只发文字描述，换出来不是那个人）
              const personPhotos = viaUrl && person.portrait && st.personMode !== 'text' ? await portraitPhotoUrls(S, person.portrait) : [];
              const spReq = sp ? await speechRequestOf(S, engine, sp, { products, scene, relayKey }) : null;
              const images = spReq ? spReq.images : viaUrl
                ? [...personPhotos, ...(await fallbackImages(S, products, relayKey, scene))]
                : [...person.images, ...products.map((x) => ({ url: x.url })), ...(scene ? [{ url: scene.url }] : []), ...(relay ? [{ url: relay.url }] : [])];
              const videos = spReq ? spReq.videos : [];
              // 提示词：先拼「画布式」草稿，再连同引擎对应的 skill 交给 LLM 优化（D83）。
              // 换引擎时（真人拒收改投 HappyWan）指代和 skill 都跟着变，所以每次提交前按当前引擎重新走一遍（有缓存，不重复花钱）。
              // 发给 HappyWan 的图按 人物照片 → 产品图 → 背景图 → 末帧 排，草稿里的 @图片N 编号要和实际发出去的图对得上。
              const promptPerson = viaUrl
                ? (personPhotos.length ? { ...person, mode: 'asset', images: personPhotos } : { ...person, mode: person.mode === 'asset' ? 'text' : person.mode, images: [] })
                : person;
              const promptRelay = viaUrl ? (relayKey ? { url: relayKey } : null) : relay;
              const audios = voiceRefUrl && engine.audioLabel ? [{ url: voiceRefUrl }] : [];
              const speechArg = speech?.text ? { text: speech.text, voiceRef: audios.length ? engine.audioLabel : '' } : null;
              const promptArgs = { engine, person: promptPerson, products, relay: promptRelay, productName: segName, lookPlan, scene, noProduct: !lookPlan && !products.length && !p.product?.name };
              // 有背景参考图时以图为准，@场景 认出来的那句文字描述不再重复写（两边说法不一样会打架）
              const extraTxt = [S.project(p.id).settings.extraAll, scene ? '' : S.project(p.id).settings.sceneNote, seg.extra_prompt].filter(Boolean).join('；');
              const draft = spReq
                ? [speechPrompt({ text: speechArg?.text || '', voiceRef: speechArg?.voiceRef || '', person: sp.per, product: sp.prod ? { name: sp.prod.name, parts: sp.prod.immutable?.other || '' } : null, plan: sp.plan, scene: sp.sceneText, sceneLabel: spReq.sceneLabel, sceneMode: sp.sceneMode, productLabels: spReq.productLabels, genSec, refSec: clipLen, plain: textModeOf(S, S.project(p.id)) === 'plan', times: speechTimesOf(speech), voiceover: sp.voiceover, scenes: (sp.scenes || []).map((x) => ({ ...x, label: sp.per.sceneImage?.[x.k] != null ? engine.refLabel(sp.per.sceneImage[x.k]) : '' })) }),
                  spReq.relayLabel ? `${spReq.relayLabel}是上一段的最后一帧，画面从${spReq.relayLabel}的人物姿态和画面状态自然开始。` : '',
                  extraTxt ? `补充要求：${extraTxt}` : ''].filter(Boolean).join('\n')
                : buildPrompt({ ...promptArgs, extraPrompt: extraTxt, textMode: textModeOf(S, S.project(p.id)), segTexts: textsInSegment(S.project(p.id).settings.textContract || [], seg), segSubs: S.project(p.id).storyboard?.timeline?.custom ? subsInSegment(latestScript(S, p.id)?.lines, seg) : null, sceneMode: sceneModeOf(S, S.project(p.id)), speech: speechArg });
              // 口播模板按用户的写法原样提交，不交给 skill 改写（12-18 真机：改写后加了「口型不变」、标题没了、各段字幕样式不一样）；
              // 只在后面加读音提示。VIDEO_PROMPT_OPTIMIZE_SPEECH=on 可以重新打开（口播稿原文 / 音色参考被改就退回模板）
              const mustKeep = speechArg ? [speechArg.text, ...(speechArg.voiceRef ? [`${sp?.voiceover ? '旁白' : '人物'}音色参考${speechArg.voiceRef}`] : [])] : [];
              const { prompt: prompt0, opt: promptOpt } = (speechArg || (spReq && mute)) && !S.cfg.videoPrompt?.optimizeSpeech
                ? { prompt: draft, opt: { skipped: 'speech-template' } }
                : await optimizeVideoPrompt(S, ctx, { engine, draft, roles: imageRolesOf(promptArgs), segIdx: seg.idx, st, save, mustKeep });
              // 口播读音提示（拼音）：放在优化之后，优化器改不到
              const reading = speechArg ? await speechReadingLine(S, ctx, seg, speechArg.text, st, save) : '';
              const prompt = reading ? `${prompt0}\n${reading}` : prompt0;
              const seed = 1000 + roundNo * 97 + c.slot * 13;
              const yuan = engine.estimateYuan(genSec, resolution);
              try { S.precheck(p, yuan, `第 ${n} 段`); }
              catch (e) {
                // 余额不足：这一段停在「等充值后继续」，这一版保持排队，充值后从这里接着提交
                if (e.code === ERR.INSUFFICIENT_CREDITS) { setSeg(S, seg.id, { status: 'waiting_credits' }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); throw e; }
                setCand(S, c.id, { status: 'failed', error: e.message }); fail(e.message); throw new NonRetryableError(e.code, e.message);
              }
              const localVideo = S.storage.kind === 'local' ? S.storage.pathOf(seg.masked_keys?.clean || seg.clip_key) : null; // 仅 mock 引擎使用（模拟模型：在擦过字的参考上换色）
              // 每条作品同时在跑（已提交、还没出结果）的段最多 SEGMENT_CONCURRENCY 段：提交完就去等结果、不占任务名额，
              // 不在这里拦的话会一下全提交出去（12-18 真机：暂停前已经提交了 6 段）
              const cap = Math.max(1, S.cfg.video?.segmentConcurrency || 3);
              const busy = S.db.get("SELECT COUNT(DISTINCT segment_id) n FROM candidates WHERE project_id=? AND status='running' AND segment_id!=?", p.id, seg.id).n;
              if (busy >= cap) {
                setSeg(S, seg.id, { status: 'pending' });
                S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
                ctx.yield(S.cfg.providerMode === 'mock' ? 300 : 8000, `第 ${n} 段排队：同时最多做 ${cap} 段`);
              }
              try {
                // durationSec 单独给出：HappyWan 要显式传时长（2~45 秒），Seedance 用 duration=-1 不看它
                const r = await engine.submit({ prompt, videoUrl, images, audios, videos, seed, resolution, durationSec: genSec, meta: { hasFace: !!seg.has_face, mask, slot: c.slot, round: roundNo - st.firstRound, maskAttempt: st.maskLevel, segmentIndex: seg.idx, localVideo, durationSec: seg.duration } });
                const charge = S.recordCost(ctx, { provider: engine.name, model: engine.label, yuan, usage: { seconds: genSec, resolution } }, { kind: 'video', note: `生成 段${n} r${roundNo} c${c.slot}`, label: `第 ${n} 段${roundNo > st.firstRound ? '（自动重做）' : ''}` });
                // 变装对位：第一次真正开始做视频后锁住（之后只能在单段重做时换某一套）
                { const lm = S.project(p.id).look_map; if (lm && !lm.lockedAt) S.updateProject(p.id, { look_map: { ...lm, lockedAt: now() } }); }
                setCand(S, c.id, { status: 'running', remote_task_id: r.taskId, mask, cost_id: charge?.costId || null, cost_yuan: yuan, request: { engine: engine.name, prompt, draftPrompt: draft, promptOpt, images: images.length, audios: audios.length, videos: videos.length, seed, refKey, relayKey, resolution, durationSec: genSec, ...(speechArg ? { speech: speechArg.text } : {}), ...(sp ? { personMode: sp.per.mode } : {}) } });
                ctx.log(`第 ${n} 段${N > 1 ? `第 ${c.slot + 1} 版` : ''}已开始生成`);
                break;
              } catch (e) {
                // 保留原视频人物时，有兜底引擎就不打码（打了码模型就看不到要保留的脸），直接走下面的兜底；没有兜底才打码，至少把这段做出来
                if (e.code === ERR.PRIVACY_VIDEO && st.maskLevel < MASK_LEVELS.length - 1 && canMask()) { st.maskLevel++; save(); continue; }
                if (e.code === ERR.PRIVACY_VIDEO) {
                  // 打码三级都救不回来（画面里始终是真人）→ 换 HappyWan 这类全能参考引擎再试一次，不再打码
                  const hw = fellBack ? null : privacyFallback(S, engine);
                  if (hw) {
                    ctx.warn(`第 ${n} 段：真人素材被 Seedance 拒收，改投 ${hw.label}（${happyWanResLabel(S)}）继续`);
                    engine = hw; fellBack = true;
                    st.maskLevel = 0; st.personMode = st.personMode || null; save();
                    setCand(S, c.id, { provider: hw.name });
                    continue;
                  }
                  fail('这一段的原视频画面暂时没法用来生成，建议换一条对标，或联系我们处理');
                  throw new NonRetryableError(ERR.PRIVACY_VIDEO, `段 ${n}：参考视频处理后仍被拒收（PrivacyInformation）`);
                }
                if (e.code === ERR.PRIVACY_IMAGE && person.mode === 'asset') {
                  ctx.warn('人物照片这次没能直接使用，本段改用照片特征生成（完成人像认证后会更稳定）');
                  person = { ...person, mode: 'text', images: [] }; st.personMode = 'text'; save(); continue;
                }
                if (e.code === ERR.PRIVACY_IMAGE) {
                  // 参考图（产品图 / 上一段末帧）里有真人脸被拒收：没有打码可救，直接换 HappyWan 这类全能参考引擎再试
                  const hw = fellBack ? null : privacyFallback(S, engine);
                  if (hw) {
                    ctx.warn(`第 ${n} 段：参考图被判为含真人被 ${engine.label} 拒收，改投 ${hw.label}（${happyWanResLabel(S)}）继续`);
                    engine = hw; fellBack = true; st.maskLevel = 0; st.personMode = 'text'; save();
                    person = { ...person, mode: person.mode === 'asset' ? 'text' : person.mode, images: [] };
                    setCand(S, c.id, { provider: hw.name });
                    continue;
                  }
                  fail('这一段的参考图暂时没法用来生成，建议换一条对标，或联系我们处理');
                  throw new NonRetryableError(ERR.PRIVACY_IMAGE, `段 ${n}：参考图被拒收（InputImageSensitiveContentDetected.PrivacyInformation）`);
                }
                // 可重试的错误（超时 / 网络 / 5xx）：这一版保持排队，交给队列重试时重新提交；不白白用掉一轮自动重做
                if (isRetryable(e)) { setCand(S, c.id, { error: e.message }); throw e; }
                // 上游明确拒收（400 参数不合法等）：重试同样的输入必然同样失败，落成失败别再排队；客户侧只给大白话
                // 但原始报文要留住：PROVIDER_REJECT 的客户文案是固定的大白话，不留原始报文就只能靠猜（排查过 HappyWan
                // 的 Unsupported media type 被吞掉，绕了一大圈）。原始码/报文写进 request.upstreamError，不影响客户接口。
                setCand(S, c.id, {
                  status: 'failed',
                  error: e.code === ERR.PROVIDER_REJECT ? ERROR_TEXT[ERR.PROVIDER_REJECT] : e.message,
                  request: { ...(c.request || {}), upstreamError: { code: e.code || '', message: String(e.message || '').slice(0, 800) } },
                });
                ctx.warn(`这一版没能开始生成：${e.code || ''} ${e.message}`);
                break;
              }
            }
          }

          // 2. 轮询（让出 worker）
          cands = candRows(S, seg.id, quality).filter((c) => c.round === roundNo);
          for (const c of cands.filter((x) => x.status === 'running')) {
            // 同一段里的不同版本可能跑在不同引擎上（真人拒收后改投 HappyWan），轮询要按各自的引擎问
            const eng = (c.provider && S.providers.video.get(c.provider)) || engine;
            const r = await eng.poll(c.remote_task_id);
            if (r.status === 'succeeded') {
              ctx.progress(0.6, `第 ${n} 段生成好了，正在自动检查`);
              const base = `${S.keyPrefix(p.account_id, p.id)}/render/seg${seg.idx}_r${roundNo}_c${c.slot}`;
              let local = join(dir, `${c.id}.mp4`);
              writeFileSync(local, await fetchBuffer(r.videoUrl));
              if (winLen) {
                // 按参考窗口生成的：原样留一份，再按这一段在窗口里的位置剪出来（生成时长和窗口不一样时按比例换算）
                await S.putFile(`${base}_full.mp4`, local);
                const got = (await probe(local)).duration || winLen;
                const k = got / winLen;
                const a = Math.max(0, (seg.start - seg.ref_start) * k);
                local = await cutSegment(local, a, Math.min(got, a + seg.duration * k), join(dir, `${c.id}_cut.mp4`));
              }
              await S.putFile(`${base}.mp4`, local);
              const lf = await lastFrame(local, join(dir, `${c.id}_last.jpg`));
              await S.putFile(`${base}_last.jpg`, lf);
              const th = await extractFrame(local, 0.5, join(dir, `${c.id}_thumb.jpg`), { width: 360 });
              await S.putFile(`${base}_thumb.jpg`, th);
              let qc;
              try { qc = await runQc(S, ctx, p, { ...c, _maskBarsDrawn: r.meta?.maskBarsDrawn }, local, dir, person, seg); }
              catch (e) {
                if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
                ctx.warn(`自动检查没完成（交给你判断）：${e.message}`); qc = { score: 0.6, issues: [], summary: '自动检查没完成，请你看一下' }; }
              qc = await speechAudioCheck(S, ctx, p, seg, `${base}.mp4`, local, speech, qc);
              // P6：把上游返回的用量记下来（只记录，不改扣费；联调时用 completion_tokens 校准）
              const prevReq = candRows(S, seg.id, quality).find((x) => x.id === c.id)?.request || c.request || {};
              setCand(S, c.id, { status: 'succeeded', video_key: `${base}.mp4`, last_frame_key: `${base}_last.jpg`, thumb_key: `${base}_thumb.jpg`, qc, score: qc.score, request: { ...prevReq, usage: r.usage || null } });
              ctx.log(`第 ${n} 段自动检查 ${Math.round(qc.score * 100)} 分：${qc.summary || ''}`);
              S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
            } else if (r.status === 'failed') {
              // 上游失败任务不计费 → 这部分积分全额退还（含利润）
              S.refundCost(ctx, c.cost_id, eng.refundRatioOnFailure?.(r.error) ?? 1, `第 ${n} 段这一版没生成出来`);
              if (r.error?.code === ERR.PRIVACY_VIDEO && st.maskLevel < MASK_LEVELS.length - 1 && canMask()) { st.maskLevel++; save(); setCand(S, c.id, { status: 'queued', remote_task_id: null, cost_id: null }); continue; }
              // 打码用尽后，这一版也转投兜底引擎重新提交（不是同一次任务重试，是换引擎重做）
              if (r.error?.code === ERR.PRIVACY_VIDEO && !fellBack) {
                const hw = privacyFallback(S, engine);
                if (hw) {
                  ctx.warn(`第 ${n} 段：真人素材被 ${eng.label} 拒收，改投 ${hw.label}（${happyWanResLabel(S)}）重做`);
                  engine = hw; fellBack = true; st.maskLevel = 0; save();
                  setCand(S, c.id, { status: 'queued', remote_task_id: null, cost_id: null, provider: hw.name });
                  continue;
                }
              }
              // 异步任务被上游判为「参考图含真人」时，同样换兜底引擎重做
              if (r.error?.code === ERR.PRIVACY_IMAGE && !fellBack) {
                const hw = privacyFallback(S, engine);
                if (hw) {
                  ctx.warn(`第 ${n} 段：参考图被判为含真人被 ${eng.label} 拒收，改投 ${hw.label}（${happyWanResLabel(S)}）重做`);
                  engine = hw; fellBack = true; st.maskLevel = 0; st.personMode = 'text'; save();
                  person = { ...person, mode: person.mode === 'asset' ? 'text' : person.mode, images: [] };
                  setCand(S, c.id, { status: 'queued', remote_task_id: null, cost_id: null, provider: hw.name });
                  continue;
                }
              }
              // 上游拒收（参数/素材不合规）：客户侧给大白话，原始报文同时写进 request.upstreamError 留档
              setCand(S, c.id, {
                status: 'failed',
                error: r.error?.code === ERR.PROVIDER_REJECT ? ERROR_TEXT[ERR.PROVIDER_REJECT] : (r.error?.message || '生成失败'),
                request: { ...(c.request || {}), upstreamError: { code: r.error?.code || '', message: String(r.error?.message || '').slice(0, 800) } },
              });
              ctx.warn(`第 ${n} 段这一版没生成出来：${r.error?.code || ''} ${r.error?.message || ''}`);
            }
          }
          cands = candRows(S, seg.id, quality).filter((c) => c.round === roundNo);
          if (cands.some((c) => c.status === 'queued')) continue;
          if (cands.some((c) => c.status === 'running')) {
            const done = cands.filter((c) => ['succeeded', 'failed'].includes(c.status)).length;
            ctx.progress(0.2 + 0.4 * (done / cands.length), `第 ${n} 段生成中，约 4~6 分钟`);
            ctx.yield(S.cfg.providerMode === 'mock' ? 600 : 15000, `第 ${n} 段生成中`);
          }

          // 3. 选优 / 自动重做 / 交给客户
          const all0 = candRows(S, seg.id, quality).filter((c) => c.status === 'succeeded');
          // 客户点了重做（12-20 线上：重做出来的新版检查分低一点，系统又选回了旧版）：只在这次重做出来的版本里挑
          const mine = segRow(S, seg.id)?.redo ? all0.filter((c) => c.round >= st.firstRound) : [];
          const all = mine.length ? mine : all0;
          const best = all.filter((c) => c.score >= pass && !c.qc?.hardFail).sort((a, b) => b.score - a.score)[0];
          const roundsUsed = roundNo - st.firstRound;
          if (!best && roundsUsed < maxRounds && (all.length || cands.some((c) => c.status === 'failed'))) {
            ctx.warn(`第 ${n} 段自动检查没达标（≥${Math.round(pass * 100)} 分），自动再做一版`);
            st.round = roundNo + 1; save();
            continue;
          }
          // 默认 maxRerender=0：首版生成完就交给客户预览，不再静默自动重做扣费；检查意见只作为温和提示显示在卡片上（客户可以说一句再重做）
          const pick = best || all.sort((a, b) => b.score - a.score)[0];
          if (pick) {
            await postprocessCandidate(S, ctx, p, seg, pick, dir);
            setSeg(S, seg.id, { status: 'preview_ready', chosen_candidate_id: pick.id, approved: 1, redo: 0, error: null }); // 已好的保持固定（相当于已确认）
            ctx.log(`第 ${n} 段已就绪（自动检查 ${Math.round(pick.score * 100)} 分）`);
            S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
            return { chosen: pick.id, score: pick.score };
          }
          fail('这一段没生成出来，积分已退回；可以单独重做这一段');
          throw new AppError(ERR.PROVIDER_ERROR, `段 ${n} 所有候选都生成失败`);
        }
      } catch (e) {
        // 任务彻底失败（重试用完 / 不可重试）时，顺手把这一段标成 failed。
        // 以前只有执行体里显式调 fail() 才改段状态；上游 400 这类错误一路冒到队列层失败后，
        // 段状态就一直停在 rendering，界面永远显示「正在做第 N 段」转圈（2026-12-15 实测卡死）。
        // YieldSignal / WaitSignal / 取消都是「让出」，不是失败，保持原状态不动。
        if (!(e instanceof YieldSignal) && !(e instanceof WaitSignal) && e?.code !== ERR.CANCELLED) {
          const cur = segRow(S, seg.id);
          // 只在还处于「做这一段」的过程中才接管，别覆盖别处已经写好的结果
          if (cur && ['rendering', 'queued', 'waiting'].includes(cur.status)) {
            setSeg(S, seg.id, { status: 'failed', error: e?.code === ERR.PROVIDER_REJECT ? ERROR_TEXT[ERR.PROVIDER_REJECT] : (e?.message || '这一段没做出来') });
            S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
          }
        }
        throw e;
      } finally { S.rmTmp(dir); }
    },
  };
}

/** 段后处理任务：换了一版 / 配音改了 → 重新对口型、配声 */
export function segmentPostHandler(S) {
  return {
    concurrency: 3,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const seg = segRow(S, ctx.payload.segmentId);
      const c = seg && candRows(S, seg.id).find((x) => x.id === ctx.payload.candidateId);
      if (!c || c.status !== 'succeeded') return { skipped: true };
      // 这一版已经对好这份配音了：不再调对口型、不再扣费（同一版同一份配音只对一次）
      if (c.preview_key && c.voice_hash === segVoiceHash(latestScript(S, p.id), seg)) return { skipped: true, reason: '已按最新配音对好' };
      const dir = S.tmpDir('post');
      try {
        ctx.progress(0.2, `第 ${seg.idx + 1} 段按最新配音对口型`);
        const r = await postprocessCandidate(S, ctx, p, seg, c, dir);
        S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
        return r;
      } finally { S.rmTmp(dir); }
    },
  };
}

function segs(S, p) { return S.db.all('SELECT id FROM segments WHERE project_id=? ORDER BY idx', p.id).map((r) => segRow(S, r.id)); }
/** 给「分段替换要求」看的：这一段先后穿哪套、换成什么（不是变装视频返回 null） */
function lookLinesOf(S, p, s) {
  const plan = lookPlanOf(S, p, s);
  if (!plan) return null;
  const items = p.storyboard?.looks?.items || [];
  return plan.map((x) => ({ start: x.start + (Number(s.start) || 0), end: x.end + (Number(s.start) || 0), original: items.find((y) => y.id === x.look)?.desc || '', product: x.product?.name || null, immutable: x.product ? immutableOther(x.product) : '', ...(x.before ? { before: true } : {}) }));
}
const immutableOther = (pr) => pr?.immutable?.other || '';
const lastFrameOf = (S, cid) => (cid ? S.db.get('SELECT last_frame_key FROM candidates WHERE id=?', cid)?.last_frame_key : null);

/** 一段一段做：段与段串行（镜头衔接），每段完成即返回给客户 */
export function renderHandler(S) {
  return {
    concurrency: 4,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      if (!p.storyboard) throw new NonRetryableError(ERR.BAD_INPUT, '原视频还没看完');
      if (!['confirmed', 'skipped'].includes(p.lookbook?.status)) throw new NonRetryableError(ERR.BAD_INPUT, '请先确认形象预览');
      const sc = latestScript(S, p.id);
      if (sc?.lines?.some((l) => l.text) && !sc.voice?.lines?.length) throw new NonRetryableError(ERR.BAD_INPUT, '请先完成配音（每段里要能看到对好的口型）');
      const all = segs(S, p);
      await ctx.step('precheck', async () => {
        const todo = all.filter((s) => ctx.payload.force || !['preview_ready', 'needs_review'].includes(s.status));
        const bm = S.db.get('SELECT * FROM benchmarks WHERE id=?', p.selected_benchmark_id);
        if (bm) S.db.run('INSERT OR REPLACE INTO benchmark_memory(account_id,platform,item_id,kind,title,created_at) VALUES(?,?,?,?,?,?)', p.account_id, bm.platform, bm.item_id, 'generated', '', now());
        ctx.log(`开始做 ${todo.length} 段`);
        return { n: todo.length };
      });
      // 逐段替换要求和文字契约互不依赖，同时写（D103）
      const contracts = ctx.step('contracts', async () => {
        // 整条一次生成（商品换物 D100 / 卡点变装 D94）：提示词是固定结构，不用再逐段让 AI 写替换要求（以前写了也只存档、不发给视频模型）
        if (p.storyboard.productWhole || p.storyboard.outfitWhole) {
          for (const s of all) setSeg(S, s.id, { contract: { change: p.storyboard.outfitWhole ? '整条一次换成你选的衣服和配好的造型' : '整条一次把原视频里的产品换成你选的产品' } });
          return true;
        }
        ctx.progress(0.03, 'AI 为每一段写好替换要求');
        const person = await personRefs(S, ctx, p, S.tmpDir('c'));
        const data = await S.llm(ctx, 'segmentContract', { productName: p.product?.name || '产品', hasProductRefs: !!p.product?.assetIds?.length, immutable: p.product?.immutable, hasPerson: person.mode !== 'none', personText: person.text, hasSceneRef: !!sceneAsset(S, p), sceneKeep: sceneModeOf(S, p) === 'keep', styleAnchor: p.storyboard.styleAnchor || p.storyboard.analysis?.styleAnchor, brief: p.brief,
          segments: all.map((s) => ({ index: s.idx, start: s.start, end: s.end, duration: s.duration, part: s.part || '', purpose: s.purpose || '', shots: (p.storyboard.shots || []).filter((x) => s.shot_indexes.includes(x.index)), looks: lookLinesOf(S, p, s) })) }, { model: S.cfg.llm.models.script, label: '分段制作' });
        for (const c of data?.segments || []) { const s = all.find((x) => x.idx === Number(c.index)); if (s) setSeg(S, s.id, { contract: c }); }
        return true;
      });
      // 逐段文字契约：原片每处屏幕文字 保留 / 替换 / 删除（换说法保留原意、换成客户的产品，违禁词过滤）
      const textContract = ctx.step('textContract', async () => {
        const texts = p.storyboard.texts || [];
        if (!texts.length) { S.patchSettings(p.id, { textContract: [] }); return 0; }
        // 无字版（AI 改写的口播也走，D107）：字由每段的字幕规划决定，不用再花钱逐处改写
        if (textModeOf(S, p) === 'plan' && !p.storyboard?.timeline?.custom) { S.patchSettings(p.id, { textContract: [] }); return 0; }
        // 2026-12-17：只换口播稿、没有产品 → 标题/花字一律照抄原文（不交给 AI 换说法），原字幕删掉（按新稿子出字幕）
        if (p.storyboard?.timeline?.custom && !p.product?.name && !lookedProductNames(S, p).length) {
          const items = normalizeContract(texts, { items: texts.map((t) => ({ id: t.id, action: t.style === '字幕' ? 'delete' : 'keep', text: t.text })) });
          ctx.log(`只换口播稿：原片的 ${items.filter((x) => x.action === 'keep').length} 处标题/花字照抄原文`);
          S.patchSettings(p.id, { textContract: items });
          for (const s of all) setSeg(S, s.id, { text_contract: textsInSegment(items, s) });
          return items.length;
        }
        // 2026-12-25（D102）：卡点变装的标题 / 花字照原片放回去，一字不改，不让 AI 换说法
        if (keepsOriginalTexts(p)) {
          const items = originalContract(texts, { speaking: narrationOf(p.storyboard).present, changes: p.storyboard.looks?.changes || [] });
          ctx.log(`卡点变装：原片的 ${items.length} 处文字，${items.filter((x) => x.action === 'keep').length} 处照原样放回去，其余去掉`);
          S.patchSettings(p.id, { textContract: items });
          for (const s of all) setSeg(S, s.id, { text_contract: textsInSegment(items, s) });
          return items.length;
        }
        let data = null;
        try { data = await S.llm(ctx, 'textContract', { goal: p.goal, brief: p.brief, productName: p.product?.name, sellingPoints: p.product?.sellingPoints, texts, productNames: lookedProductNames(S, p) }, { model: S.cfg.llm.models.script }); }
        catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e; ctx.warn(`文字改写没完成，先保留原文意思：${e.message}`); }
        const items = normalizeContract(texts, data);
        const issues = checkContract(items);
        if (issues.length) ctx.warn(`文字检查：${issues.map((x) => x.issue).join('；')}`);
        S.patchSettings(p.id, { textContract: items });
        for (const s of all) setSeg(S, s.id, { text_contract: textsInSegment(items, s) });
        return items.length;
      });
      await allDone(contracts, textContract);
      S.updateProject(p.id, { stage: 'preview' });
      let relayKey = null;
      // 2026-12-18 同时生成：第 1 个还没好的段先单独做（定下新背景），其余段一起提交、不再一段等一段；
      // 背景要换成相近场景（没给背景图）时，各段拿第 1 段的画面当背景参考图，背景才一致。SEGMENT_PARALLEL=off 退回逐段接力。
      const par = S.cfg.video.parallel !== false && all.length > 1;
      // 画外旁白按镜头分段：每段照自己的定妆照，背景早就定好了，不用等第 1 段，全部一起做
      const needAnchor = !sceneAsset(S, p) && sceneModeOf(S, p) === 'similar' && !voiceoverWork(S, p);
      let anchorKey = null;
      const isDone = (x) => ['preview_ready', 'needs_review'].includes(x.status) && x.chosen_candidate_id;
      const batch = [];
      for (const s0 of all) {
        const s = segRow(S, s0.id);
        if (isDone(s) && !ctx.payload.force) {
          relayKey = S.cfg.video.relay ? lastFrameOf(S, s.chosen_candidate_id) : null;
          if (par && !anchorKey && s.kind !== 'tail') anchorKey = lastFrameOf(S, s.chosen_candidate_id);
          continue;
        }
        // 已经有一段做好（背景定了），或者背景不用统一：剩下的段放进同一批，一起提交
        if (par && (anchorKey || !needAnchor)) { batch.push(s); continue; }
        // 这一段正被「按你的要求重做」：等它做完再往下（不重复提交）
        if (S.db.get("SELECT id FROM jobs WHERE type='render_segment' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.segmentId')=? AND (parent_id IS NULL OR parent_id!=?)", s.id, ctx.job.id)) ctx.yield(S.cfg.providerMode === 'mock' ? 500 : 5000, `第 ${s.idx + 1} 段正在按要求重做`);
        if (S.project(p.id).settings.paused && !S.db.get("SELECT id FROM jobs WHERE idempotency_key=?", `${ctx.job.id}:seg:${s.id}`)) { ctx.progress(0.5, '已暂停'); ctx.waitFor('paused'); }
        const child = ctx.enqueueChild({ type: 'render_segment', payload: { projectId: p.id, segmentId: s.id, relayKey, quality: 'preview' }, idempotencyKey: `${ctx.job.id}:seg:${s.id}`, maxAttempts: 3 });
        const cj = S.queue.get(child.id);
        if (!['succeeded', 'failed', 'cancelled'].includes(cj.status)) {
          const doneN = all.filter((x) => ['preview_ready', 'needs_review'].includes(segRow(S, x.id).status)).length;
          ctx.progress(0.05 + 0.9 * (doneN / all.length), cj.status === 'waiting' ? `第 ${s.idx + 1} 段等你挑一版` : `正在做第 ${s.idx + 1}/${all.length} 段`);
          ctx.yield(cj.status === 'waiting' ? 10000 : S.cfg.providerMode === 'mock' ? 500 : 10000, `等待第 ${s.idx + 1} 段`);
        }
        const fresh = segRow(S, s.id);
        if (isDone(fresh)) {
          relayKey = S.cfg.video.relay ? lastFrameOf(S, fresh.chosen_candidate_id) : null;
          if (par && !anchorKey) anchorKey = lastFrameOf(S, fresh.chosen_candidate_id);
        } else {
          if (cj.error_code === ERR.CREDIT_CAP) throw new NonRetryableError(cj.error_code, cj.error);
          ctx.warn(`第 ${s.idx + 1} 段没生成出来（${fresh.error || ''}），下一段不做镜头衔接`); relayKey = null;
        }
      }
      if (batch.length) {
        if (S.project(p.id).settings.paused && !batch.some((s) => S.db.get('SELECT id FROM jobs WHERE idempotency_key=?', `${ctx.job.id}:seg:${s.id}`))) { ctx.progress(0.5, '已暂停'); ctx.waitFor('paused'); }
        // 第 1 段的画面里有人、有字幕：先用生图模型去掉人和字，只留空房间当背景参考（只做一次，各段共用）
        const sceneKey = needAnchor && anchorKey ? await ctx.step('scenePlate', () => makeScenePlate(S, ctx, p, anchorKey)) : null;
        const kids = [];
        for (const s of batch) {
          // 这一段正被「按你的要求重做」：不重复提交，等它自己做完
          const ext = S.db.get("SELECT id FROM jobs WHERE type='render_segment' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.segmentId')=? AND (parent_id IS NULL OR parent_id!=?)", s.id, ctx.job.id);
          if (ext) { kids.push(S.queue.get(ext.id)); continue; }
          // 片尾续拍要接上一截的尾帧，它自己会等上一截做好
          const c = ctx.enqueueChild({ type: 'render_segment', payload: { projectId: p.id, segmentId: s.id, relayKey: null, sceneKey: s.kind === 'tail' ? null : sceneKey, quality: 'preview' }, idempotencyKey: `${ctx.job.id}:seg:${s.id}`, maxAttempts: 3 });
          kids.push(S.queue.get(c.id));
        }
        if (!ctx.getStep('batchLogged')) { ctx.setStep('batchLogged', true); ctx.log(`其余 ${batch.length} 段同时提交${sceneKey ? '（背景统一参考第 1 段的画面）' : ''}`); }
        const busy = kids.filter((k) => k && !['succeeded', 'failed', 'cancelled'].includes(k.status));
        if (busy.length) {
          const doneN = all.filter((x) => ['preview_ready', 'needs_review'].includes(segRow(S, x.id).status)).length;
          ctx.progress(0.05 + 0.9 * (doneN / all.length), `${doneN}/${all.length} 段好了，其余同时在做`);
          ctx.yield(busy.some((k) => k.status === 'waiting') ? 10000 : S.cfg.providerMode === 'mock' ? 500 : 10000, '等各段做完');
        }
        const cap = kids.find((k) => k?.error_code === ERR.CREDIT_CAP);
        if (cap) throw new NonRetryableError(cap.error_code, cap.error);
      }
      const final = segs(S, p);
      const ok = final.filter((x) => x.status === 'preview_ready').length;
      S.notify(p.account_id, { projectId: p.id, kind: ok === final.length ? 'done' : 'action', title: ok === final.length ? '每段都做好了，可以合成成片了' : `${ok}/${final.length} 段好了`, body: ok === final.length ? '不满意哪一段，在下面说一句就只重做那一段。' : '有的段没做出来，在下面说一句可以单独重做。' });
      ctx.progress(1, `分段完成 ${ok}/${final.length} 段`);
      return { done: ok, total: final.length };
    },
  };
}

/**
 * 合成成片：先等配音 / 对口型都跟上最新文案，再拼接 + 配音 + 字幕 + 导出（不再重跑视频生成）。
 * 原则（R9-6 H2）：成片里每一段的声音、字幕、嘴型都对应最新文案；同一版同一份配音只对一次口型、只扣一次。
 */
export function finalizeHandler(S) {
  return {
    concurrency: 4,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      try {
        S.db.run("UPDATE segments SET approved=1 WHERE project_id=? AND status='preview_ready' AND chosen_candidate_id IS NOT NULL", p.id);
        const all = segs(S, p);
        const notReady = all.filter((s) => s.status !== 'preview_ready' || !s.chosen_candidate_id);
        if (notReady.length) throw new NonRetryableError(ERR.BAD_INPUT, `第 ${notReady.map((s) => s.idx + 1).join('、')} 段还没做好`);
        await ctx.step('precheck', async () => {
          ctx.log(`开始合成成片（${all.length} 段）`);
          S.updateProject(p.id, { state: 'finalizing' });
          return { n: all.length };
        });
        S.updateProject(p.id, { stage: 'final' });

        // 1. 先等本作品所有进行中的配音 / 对口型（客户可能刚改完就点了合成；自己排的子任务也算）
        for (;;) {
          const busy = S.db.all("SELECT status FROM jobs WHERE project_id=? AND type IN ('voice','segment_post') AND status IN ('queued','running','waiting')", p.id);
          if (!busy.length) break;
          const allWaiting = busy.every((x) => x.status === 'waiting');
          ctx.progress(0.2, allWaiting ? '等你点「继续」或充值后接着合成' : '配音和对口型更新中');
          ctx.yield(allWaiting ? 10000 : (S.cfg.providerMode === 'mock' ? 500 : 5000), allWaiting ? '等继续或充值' : '等配音和对口型');
        }

        // 2. 配音：有任何一句对不上就补配（子任务，不发「配音好了」通知）
        let sc = latestScript(S, p.id);
        const { voiceId, speed } = voiceParams(S, p);
        const stale = staleVoiceLines(S, p, sc);
        if (stale.length) {
          const fp = sha(stale.map((i) => voiceLineHash(sc.lines[i].text, voiceId, speed)).join('|')).slice(0, 10);
          const v = ctx.enqueueChild({ type: 'voice', payload: { projectId: p.id, quiet: true }, idempotencyKey: `${ctx.job.id}:voice:${fp}` });
          const vj = S.queue.get(v.id);
          if (!['succeeded', 'failed', 'cancelled'].includes(vj.status)) { ctx.progress(0.3, '补配音'); ctx.yield(S.cfg.providerMode === 'mock' ? 500 : 5000, '等待配音'); }
          if (vj.status !== 'succeeded') throw new NonRetryableError(ERR.PROVIDER_ERROR, '配音没完成，可以再点一次「合成成片」');
          sc = latestScript(S, p.id);
        }

        // 3. 逐段：嘴型要对上最新配音。同一版已经有进行中的对口型就等它，不重复排（避免重复扣费）。
        // 注意：从这里到 enqueueChild(compose) 之间不做任何 await（只有同步的 SQLite 读写和 yield），
        // 保证「检查完 → 入队」之间插不进新的改文案 / 改配音请求。
        for (const [i, s0] of all.entries()) {
          const s = segRow(S, s0.id);
          const vh = segVoiceHash(sc, s);
          const cand = S.db.get('SELECT * FROM candidates WHERE id=?', s.chosen_candidate_id);
          if (!cand) throw new NonRetryableError(ERR.BAD_INPUT, `第 ${s.idx + 1} 段还没做好`);
          if (cand.voice_hash !== vh) {
            const label = `第 ${s.idx + 1} 段按最新配音对口型`;
            const running = S.db.get("SELECT id FROM jobs WHERE type='segment_post' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.candidateId')=?", cand.id);
            if (running) {
              ctx.progress(0.35 + 0.4 * (i / all.length), label);
              ctx.yield(S.cfg.providerMode === 'mock' ? 500 : 5000, '等已排队的对口型');
            } else {
              const child = ctx.enqueueChild({ type: 'segment_post', payload: { projectId: p.id, segmentId: s.id, candidateId: cand.id }, idempotencyKey: `${ctx.job.id}:post:${s.id}:${vh}` });
              const cj = S.queue.get(child.id);
              if (!['succeeded', 'failed', 'cancelled'].includes(cj.status)) {
                ctx.progress(0.35 + 0.4 * (i / all.length), label);
                ctx.yield(S.cfg.providerMode === 'mock' ? 500 : 5000, '等待对口型');
              }
              const after = S.db.get('SELECT voice_hash FROM candidates WHERE id=?', cand.id);
              if (after?.voice_hash !== vh) ctx.warn(`${label}没来得及对好，先按现有画面合成`);
            }
          }
          // 兼容字段：拼接读 final_candidate_id，等于每段已选的那一版
          setSeg(S, s.id, { final_candidate_id: cand.id, final_status: 'done' });
        }

        // 4. 合成（拼接 + 配音 + 字幕 + 导出）
        const comp = ctx.enqueueChild({ type: 'compose', payload: { projectId: p.id, options: ctx.payload.options || {} }, idempotencyKey: `${ctx.job.id}:compose`, maxAttempts: 2 });
        const cj = S.queue.get(comp.id);
        if (!['succeeded', 'failed', 'cancelled'].includes(cj.status)) { ctx.progress(0.9, '拼接、配音、字幕、导出'); ctx.yield(S.cfg.providerMode === 'mock' ? 500 : 5000, '等待合成'); }
        if (cj.status !== 'succeeded') throw new NonRetryableError(cj.error_code || ERR.PROVIDER_ERROR, `合成没完成：${cj.error || ''}`);
        if (S.project(p.id).state !== 'done') S.updateProject(p.id, { state: 'done' });
        ctx.progress(1, '成片已就绪');
        return { renderId: cj.result?.renderId, version: cj.result?.version };
      } catch (e) {
        // 确定性失败：回到制作页，让客户能再点一次「合成成片」；让出 / 取消 / 暂停照常抛出，不回滚
        if (e instanceof NonRetryableError) {
          if (S.project(p.id).state === 'finalizing') S.updateProject(p.id, { state: ctx.payload?.backTo === 'done' ? 'done' : 'making' });
          S.notify(p.account_id, { projectId: p.id, kind: 'action', title: '合成没完成，可以再点一次「合成成片」', body: e.message });
        }
        throw e;
      }
    },
  };
}
