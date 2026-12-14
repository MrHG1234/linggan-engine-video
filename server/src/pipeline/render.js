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
import { fillRefPlaceholders } from '../prompts/index.js';
import { AppError, ERR, isRetryable } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';
import { productRefs, personRefs } from './assets.js';
import { maskVideo, lastFrame, extractFrame, probe, toDataUrl, buildAudioTrack, sliceAudio, muxPreview } from '@lj/media';
import { fetchBuffer } from '../providers/http.js';
import { latestScript } from './script.js';
import { normalizeContract, checkContract, textsInSegment, modelTextPrompt } from './texts.js';
import { voiceLineHash, voiceParams, staleVoiceLines } from './compose.js';

export const MASK_LEVELS = ['none', 'eyes', 'upper'];
const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);

export function segRow(S, id) {
  const r = S.db.get('SELECT * FROM segments WHERE id=?', id);
  return r && { ...r, shot_indexes: j(r.shot_indexes, []), masked_keys: j(r.masked_keys, {}), contract: j(r.contract, null) };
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
 * 组装视频编辑指令（分段生成要求 edit_prompt + 参考图编号 + 镜头衔接 + 补充）。
 * 优先级：原创红线/合规 > 替换规则 > 客户补充要求（补充要求只在不违反前两者时落实）。
 */
export function buildPrompt({ contract, engine, person, products, relay, productName, extraPrompt, textMode = 'overlay', segTexts = [] }) {
  const personN = person.mode === 'asset' ? person.images.length : 0;
  const personLabels = Array.from({ length: personN }, (_, i) => engine.refLabel(i));
  const productLabels = products.map((_, i) => engine.refLabel(personN + i));
  const relayLabel = relay ? engine.refLabel(personN + products.length) : '';
  let text = contract?.edit_prompt || `严格编辑@视频1：将视频中的人物替换为{{PERSON_REFS}}中的同一个人，将视频中的商品替换为{{PRODUCT_REFS}}中的${productName}{{RELAY_REF}}。几乎一比一还原原视频的动作、运镜、构图、节奏和光线；背景换成同类型、氛围相近的场景。`;
  text = fillRefPlaceholders(text, { personRefs: personLabels.length ? personLabels : ['（见下方人物说明）'], productRefs: productLabels.length ? productLabels : ['（见下方产品说明）'], relayRef: relay ? `；${relayLabel}是上一镜头的最后一帧，人物与产品外观要与它保持一致` : '' });
  if (person.mode === 'text' && person.text) text += `\n人物外貌：${person.text}（替换后的人物要符合这段描述）`;
  if (person.mode === 'none') text += '\n人物说明：客户没有指定人物——把视频中的人物换成同气质、同年龄段、但长相明显不同的另一个人（不能还是原视频里的人）。';
  if (!products.length) text += `\n产品说明：客户没有提供产品图——把视频中的商品换成同品类、但外观明显不同的近似款（颜色、纹样、细节要有区别，不能还是原视频里的那件）。`;
  // 字幕与花字：默认出干净画面（文字后期按全片风格锚统一排版叠加）；切到 model 路径时让模型直接写字
  text += textMode === 'model' ? `\n文字：${modelTextPrompt(segTexts)}` : '\n画面中不要出现任何文字、字幕、花字、贴纸（成片的字幕和花字后期按统一样式另加）。';
  if (extraPrompt) text += `\n客户补充要求（在不违反上面替换规则和合规要求的前提下落实）：${extraPrompt}`;
  return text;
}

/** 默认路径「参考帧先擦字」：把这一段参考视频里的原片文字擦掉，模型才会出干净画面 */
async function ensureCleanClip(S, p, seg, dir) {
  if (S.cfg.textRenderMode === 'model') return seg.clip_key;
  if (seg.masked_keys?.clean) return seg.masked_keys.clean;
  const items = textsInSegment(p.storyboard?.texts || [], seg);
  if (!items.length) return seg.clip_key;
  const { eraseText } = await import('@lj/media');
  const src = await S.localCopy(seg.clip_key, dir);
  const out = join(dir, `seg_${seg.idx}_clean.mp4`);
  await eraseText(src, out, items.map((t) => ({ ...t.box, start: t.relStart, end: t.relEnd })));
  const key = seg.clip_key.replace(/\.mp4$/, '_clean.mp4');
  await S.putFile(key, out);
  const masked = { ...(seg.masked_keys || {}), clean: key };
  setSeg(S, seg.id, { masked_keys: masked });
  seg.masked_keys = masked;
  return key;
}

async function ensureMaskedClip(S, ctx, p, seg, level, dir) {
  const base = await ensureCleanClip(S, p, seg, dir);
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

async function runQc(S, ctx, p, cand, videoFile, dir, person, seg) {
  const { duration } = await probe(videoFile);
  const frames = [];
  for (const [i, r] of [0.12, 0.38, 0.62, 0.9].entries()) {
    const f = await extractFrame(videoFile, duration * r, join(dir, `qc_${cand.id}_${i}.jpg`), { width: 720 });
    frames.push({ url: await toDataUrl(f, { maxEdge: 1024 }), label: `生成视频第 ${i + 1} 帧（${(duration * r).toFixed(1)} 秒）` });
  }
  const prods = (await productRefs(S, p, dir, 3)).map((x, i) => ({ ...x, label: `产品参考图${i + 1}` }));
  const persons = [];
  if (person.portrait) for (const aid of person.portrait.asset_ids.slice(0, 1)) persons.push({ url: await S.dataUrlOfKey(S.asset(aid).storage_key, dir), label: '人物参考图' });
  const expectTexts = S.cfg.textRenderMode === 'model' ? textsInSegment(p.settings.textContract || [], seg).filter((t) => t.action !== 'delete' && t.style !== '字幕').map((t) => t.text) : [];
  const qc = await S.llm(ctx, 'qc', { productName: p.product?.name || '产品', immutable: p.product?.immutable, hasPerson: persons.length > 0, hasProduct: prods.length > 0, maskUsed: cand.mask && cand.mask !== 'none', textMode: S.cfg.textRenderMode, expectTexts }, {
    vision: true, model: S.cfg.vision.qcModel, images: [...prods, ...persons, ...frames], meta: { candidateId: cand.id, maskBarsDrawn: cand._maskBarsDrawn, hasPerson: persons.length > 0 }, label: `第 ${seg.idx + 1} 段检查`,
  });
  return { ...qc, score: qcScore(qc) };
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
  const total = p.storyboard?.source?.durationSec || lines.at(-1).start + lines.at(-1).duration;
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
  const track = vh === 'silent' ? null : await ensureVoiceTrack(S, p, sc, dir);
  let slice = null;
  if (track) slice = await sliceAudio(track.file, seg.start, seg.duration, join(dir, `slice_${cand.id}.m4a`));
  const base = cand.video_key.replace(/\.mp4$/, '');
  let lipKey = null;
  const lip = S.providers.lipsync;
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

/** 一段视频的生成任务：每段直接出成片用的画面（不再有小样 → 高清两跑） */
export function renderSegmentHandler(S) {
  const pass = S.cfg.qc.passScore;
  return {
    concurrency: 3,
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
        const engine = (ctx.payload.engine && S.providers.video.get(ctx.payload.engine)) || S.providers.video.primary;
        const products = await productRefs(S, p, dir, 4);
        let person = await personRefs(S, ctx, p, dir);
        const N = Math.max(1, ctx.payload.candidates || S.cfg.video.candidates);
        const maxRounds = S.cfg.qc.maxRerender;
        const st = ctx.getStep('state') || { round: ctx.payload.startRound ?? (Math.max(-1, ...candRows(S, seg.id, quality).map((c) => c.round)) + 1), firstRound: null, maskLevel: MASK_LEVELS.indexOf(ctx.payload.mask || 'none'), personMode: null };
        if (st.firstRound === null) st.firstRound = st.round;
        const save = () => ctx.setStep('state', st);
        save(); // 先落盘：让出 worker 再回来时要接着同一轮轮询，不能另起一轮（否则会重复提交、重复扣积分）
        setSeg(S, seg.id, { status: 'rendering', error: null });
        if (st.personMode === 'text' && person.mode === 'asset') person = { ...person, mode: 'text', images: [] };
        const relayKey = ctx.payload.relayKey || null;
        const relay = relayKey ? { url: await S.dataUrlOfKey(relayKey, dir), label: '上一段末帧' } : null;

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
              const refKey = await ensureMaskedClip(S, ctx, p, seg, mask, dir);
              const videoUrl = await S.modelUrl(refKey);
              const images = [...person.images, ...products.map((x) => ({ url: x.url })), ...(relay ? [{ url: relay.url }] : [])];
              const prompt = buildPrompt({ contract: seg.contract, engine, person, products, relay, productName: p.product?.name || '产品', extraPrompt: [S.project(p.id).settings.extraAll, S.project(p.id).settings.sceneNote, seg.extra_prompt].filter(Boolean).join('；'), textMode: S.cfg.textRenderMode, segTexts: textsInSegment(S.project(p.id).settings.textContract || [], seg) });
              const seed = 1000 + roundNo * 97 + c.slot * 13;
              const yuan = engine.estimateYuan(seg.duration, resolution);
              try { S.precheck(p, yuan, `第 ${n} 段`); }
              catch (e) {
                // 余额不足：这一段停在「等充值后继续」，这一版保持排队，充值后从这里接着提交
                if (e.code === ERR.INSUFFICIENT_CREDITS) { setSeg(S, seg.id, { status: 'waiting_credits' }); S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id }); throw e; }
                setCand(S, c.id, { status: 'failed', error: e.message }); fail(e.message); throw new NonRetryableError(e.code, e.message);
              }
              const localVideo = S.storage.kind === 'local' ? S.storage.pathOf(seg.masked_keys?.clean || seg.clip_key) : null; // 仅 mock 引擎使用（模拟模型：在擦过字的参考上换色）
              try {
                const r = await engine.submit({ prompt, videoUrl, images, seed, resolution, meta: { hasFace: !!seg.has_face, mask, slot: c.slot, round: roundNo - st.firstRound, maskAttempt: st.maskLevel, segmentIndex: seg.idx, localVideo, durationSec: seg.duration } });
                const charge = S.recordCost(ctx, { provider: engine.name, model: engine.label, yuan, usage: { seconds: seg.duration, resolution } }, { kind: 'video', note: `生成 段${n} r${roundNo} c${c.slot}`, label: `第 ${n} 段${roundNo > st.firstRound ? '（自动重做）' : ''}` });
                setCand(S, c.id, { status: 'running', remote_task_id: r.taskId, mask, cost_id: charge?.costId || null, cost_yuan: yuan, request: { engine: engine.name, prompt, images: images.length, seed, refKey, relayKey, resolution } });
                ctx.log(`第 ${n} 段${N > 1 ? `第 ${c.slot + 1} 版` : ''}已开始生成`);
                break;
              } catch (e) {
                if (e.code === ERR.PRIVACY_VIDEO && st.maskLevel < MASK_LEVELS.length - 1) { st.maskLevel++; save(); continue; }
                if (e.code === ERR.PRIVACY_VIDEO) { fail('这一段的原视频画面暂时没法用来生成，建议换一条对标，或联系我们处理'); throw new NonRetryableError(ERR.PRIVACY_VIDEO, `段 ${n}：参考视频处理后仍被拒收（PrivacyInformation）`); }
                if (e.code === ERR.PRIVACY_IMAGE && person.mode === 'asset') {
                  ctx.warn('人物照片这次没能直接使用，本段改用照片特征生成（完成人像认证后会更稳定）');
                  person = { ...person, mode: 'text', images: [] }; st.personMode = 'text'; save(); continue;
                }
                // 可重试的错误（超时 / 网络 / 5xx）：这一版保持排队，交给队列重试时重新提交；不白白用掉一轮自动重做
                if (isRetryable(e)) { setCand(S, c.id, { error: e.message }); throw e; }
                setCand(S, c.id, { status: 'failed', error: e.message });
                ctx.warn(`这一版没能开始生成：${e.message}`);
                break;
              }
            }
          }

          // 2. 轮询（让出 worker）
          cands = candRows(S, seg.id, quality).filter((c) => c.round === roundNo);
          for (const c of cands.filter((x) => x.status === 'running')) {
            const r = await engine.poll(c.remote_task_id);
            if (r.status === 'succeeded') {
              ctx.progress(0.6, `第 ${n} 段生成好了，正在自动检查`);
              const base = `${S.keyPrefix(p.account_id, p.id)}/render/seg${seg.idx}_r${roundNo}_c${c.slot}`;
              const local = join(dir, `${c.id}.mp4`);
              writeFileSync(local, await fetchBuffer(r.videoUrl));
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
              // P6：把上游返回的用量记下来（只记录，不改扣费；联调时用 completion_tokens 校准）
              const prevReq = candRows(S, seg.id, quality).find((x) => x.id === c.id)?.request || c.request || {};
              setCand(S, c.id, { status: 'succeeded', video_key: `${base}.mp4`, last_frame_key: `${base}_last.jpg`, thumb_key: `${base}_thumb.jpg`, qc, score: qc.score, request: { ...prevReq, usage: r.usage || null } });
              ctx.log(`第 ${n} 段自动检查 ${Math.round(qc.score * 100)} 分：${qc.summary || ''}`);
              S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
            } else if (r.status === 'failed') {
              // 上游失败任务不计费 → 这部分积分全额退还（含利润）
              S.refundCost(ctx, c.cost_id, engine.refundRatioOnFailure?.(r.error) ?? 1, `第 ${n} 段这一版没生成出来`);
              if (r.error?.code === ERR.PRIVACY_VIDEO && st.maskLevel < MASK_LEVELS.length - 1) { st.maskLevel++; save(); setCand(S, c.id, { status: 'queued', remote_task_id: null, cost_id: null }); continue; }
              setCand(S, c.id, { status: 'failed', error: r.error?.message || '生成失败' });
              ctx.warn(`第 ${n} 段这一版没生成出来：${r.error?.message || ''}`);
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
          const all = candRows(S, seg.id, quality).filter((c) => c.status === 'succeeded');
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
      await ctx.step('contracts', async () => {
        ctx.progress(0.03, 'AI 为每一段写好替换要求');
        const person = await personRefs(S, ctx, p, S.tmpDir('c'));
        const data = await S.llm(ctx, 'segmentContract', { productName: p.product?.name || '产品', hasProductRefs: !!p.product?.assetIds?.length, immutable: p.product?.immutable, hasPerson: person.mode !== 'none', personText: person.text, styleAnchor: p.storyboard.styleAnchor || p.storyboard.analysis?.styleAnchor, brief: p.brief,
          segments: all.map((s) => ({ index: s.idx, start: s.start, end: s.end, duration: s.duration, shots: (p.storyboard.shots || []).filter((x) => s.shot_indexes.includes(x.index)) })) }, { model: S.cfg.llm.models.script, label: '分段制作' });
        for (const c of data?.segments || []) { const s = all.find((x) => x.idx === Number(c.index)); if (s) setSeg(S, s.id, { contract: c }); }
        return true;
      });
      // 逐段文字契约：原片每处屏幕文字 保留 / 替换 / 删除（换说法保留原意、换成客户的产品，违禁词过滤）
      await ctx.step('textContract', async () => {
        const texts = p.storyboard.texts || [];
        if (!texts.length) { S.patchSettings(p.id, { textContract: [] }); return 0; }
        let data = null;
        try { data = await S.llm(ctx, 'textContract', { goal: p.goal, brief: p.brief, productName: p.product?.name, sellingPoints: p.product?.sellingPoints, texts }, { model: S.cfg.llm.models.script }); }
        catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e; ctx.warn(`文字改写没完成，先保留原文意思：${e.message}`); }
        const items = normalizeContract(texts, data);
        const issues = checkContract(items);
        if (issues.length) ctx.warn(`文字检查：${issues.map((x) => x.issue).join('；')}`);
        S.patchSettings(p.id, { textContract: items });
        for (const s of all) setSeg(S, s.id, { text_contract: textsInSegment(items, s) });
        return items.length;
      });
      S.updateProject(p.id, { stage: 'preview' });
      let relayKey = null;
      for (const s0 of all) {
        const s = segRow(S, s0.id);
        if (['preview_ready', 'needs_review'].includes(s.status) && s.chosen_candidate_id && !ctx.payload.force) { relayKey = S.cfg.video.relay ? lastFrameOf(S, s.chosen_candidate_id) : null; continue; }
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
        if (fresh.chosen_candidate_id && ['preview_ready', 'needs_review'].includes(fresh.status)) relayKey = S.cfg.video.relay ? lastFrameOf(S, fresh.chosen_candidate_id) : null;
        else {
          if (cj.error_code === ERR.CREDIT_CAP) throw new NonRetryableError(cj.error_code, cj.error);
          ctx.warn(`第 ${s.idx + 1} 段没生成出来（${fresh.error || ''}），下一段不做镜头衔接`); relayKey = null;
        }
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
