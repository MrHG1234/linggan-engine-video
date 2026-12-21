// 看懂原视频：客户端下载 + ffmpeg 切镜头/抽帧/切段 + 上传 → 服务端 ASR（字级时间戳）→ 视觉逐镜头标注 → LLM 汇总 → 分镜 JSON。
import { join } from 'node:path';
import { id as newId, now, j } from '../db/index.js';
import { AppError, ERR, longestCommonSubstring, planSemanticSegments, planSegments, SEMANTIC_MAX_SEC, SEMANTIC_MIN_SEC, zhLength, outfitPrefilter, pickLookFrames, normalizeLooks, lookSpansOf, snapLooksToCuts, calibrateSentences, snapSegmentsToSentences, mergeSpeechChunks, splitLongChunks } from '@lj/shared';
import { probe, meanVolume, cutSegment, extractFrame, toDataUrl, regionSamples, detectCuts, audioEnvelope } from '@lj/media';
import { NonRetryableError } from '../queue/index.js';
import { collectTexts, normalizeStyleAnchor, textsToMeasure, textRunAround } from './texts.js';
import { recordOverlays } from './text-plan.js';
import { patchBenchmarkItem, stripAgentItem, ownKey } from './fetch-source.js';
import { analysisTimeline } from './timeline.js';
import { isBeatOutfit } from './outfit-whole.js';

const FRAME_LABEL = { first: '首帧(first)', mid: '中间帧(mid)', last: '尾帧(last)' };

/**
 * 送给 AI 看的帧（2026-12-08 拍板 P9）：客户电脑照旧抽 3 张，这里只决定送几张给 AI 看。
 * mode: auto（镜头 ≤1.5 秒 1 张、≤4 秒 2 张、更长 3 张）| 3 | 2 | 1（缺哪张就用现有的补）
 * @returns {string[]} 按 first → mid → last 排好的帧名
 */
/**
 * 看穿搭（2026-12-17）：变装视频原片有好几套衣服，要先分清「每套出现在哪」，后面才能让客户逐套指定穿哪件。
 * 先用免费规则判断像不像换装，像才花一次看图的钱；长镜头从原视频按固定间隔抽帧（卡点变装常被当成一个长镜头）。
 * 出错只记一句、按一套衣服做，不挡看原视频（余额不足照常往外抛）。
 */
export async function detectLooks(S, ctx, { item, manifestItem, shots, industry, sourceKey, duration, prefix }) {
  // 标题 / 描述：列表里存的和下载时拿到的都算（两边可能不一样，任一边像换装就看）
  const base = { ...(item || {}), ...(manifestItem || {}) };
  const join2 = (k) => [...new Set([item?.[k], manifestItem?.[k]].filter(Boolean))].join(' ');
  const fullItem = { ...base, title: join2('title'), desc: join2('desc') };
  if (!S.cfg.vision.looks) return { detected: false, reason: 'LOOKS_DETECT=off' };
  const pre = outfitPrefilter({ item: fullItem, shots, industry });
  if (!pre.run) return { detected: false, reason: pre.reason, skipped: 'rule' };
  const frames = pickLookFrames(shots, S.cfg.vision.looksMaxFrames, { sample: !!sourceKey });
  if (frames.length < 2) return { detected: false, reason: '能看的画面不够' };
  const dir = S.tmpDir('looks');
  try {
    let src = null;
    const images = [];
    for (const [i, f] of frames.entries()) {
      if (f.key) { images.push({ url: await S.dataUrlOfKey(f.key, dir, { maxEdge: 384 }), label: f.label }); continue; }
      src = src || await S.localCopy(sourceKey, dir);
      f.file = await extractFrame(src, f.t, join(dir, `look_${i}.jpg`), { width: 384 });
      images.push({ url: await toDataUrl(f.file, { maxEdge: 384 }), label: f.label });
    }
    const data = await S.llm(ctx, 'looks', { title: fullItem.title || fullItem.desc || '', music: fullItem.music?.title || '', durationSec: duration, shotCount: shots.length,
      outfits: shots.map((x) => ({ index: x.index, start: x.start, end: x.end, outfit: x.vision?.outfit || '' })), labels: frames.map((f) => f.label) },
    { vision: true, images, label: '看原视频', meta: { title: fullItem.title || '', frames } });
    const out = normalizeLooks(data, shots, frames, { minConfidence: S.cfg.vision.looksMinConfidence, total: duration });
    // 抽出来的帧没有现成的图：把每套的第一帧存下来当缩略图（制作页上要给客户看）
    for (const x of out.items || []) {
      if (x.thumbKey) continue;
      const f = frames.find((y) => y.label === x.thumbLabel && y.file);
      if (f && prefix) { x.thumbKey = `${prefix}/looks/look_${x.id}.jpg`; await S.putFile(x.thumbKey, f.file); }
    }
    return { ...out, prefilter: pre.reason, framesSent: frames.length };
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
    ctx.warn(`穿搭没看出来，先按一套衣服做：${e.message}`);
    return { detected: false, reason: '看穿搭出错', error: e.message };
  } finally { S.rmTmp(dir); }
}

/** 换装点对齐原片转场帧：量帧差找转场（峰值那一帧），出错就用看图认出来的时间 */
export async function snapLooks(S, ctx, looks, sourceKey) {
  if (!looks?.detected || !looks.changes?.length || !sourceKey) return looks;
  const dir = S.tmpDir('cuts');
  try {
    const src = await S.localCopy(sourceKey, dir);
    const r = await detectCuts(src, { out: join(dir, 'cuts.gray') });
    const { looks: out, snapped } = snapLooksToCuts(looks, r.cuts.map((c) => c.t));
    if (snapped) ctx.log(`换装点按原片的转场帧校准了 ${snapped} 处：${out.changes.map((c) => `${c.at.toFixed(2)}s`).join('、')}`);
    return out;
  } catch (e) {
    ctx.warn(`换装点没校准，用看图认出来的时间：${e.message}`);
    return looks;
  } finally { S.rmTmp(dir); }
}

/** 句子边界按声音停顿校准（出错就用 ASR 原来的时间） */
export async function calibrateBySilence(S, ctx, sentences, sourceKey) {
  if (!Array.isArray(sentences) || sentences.length < 2 || !sourceKey || S.cfg.providerMode === 'mock') return sentences;
  const dir = S.tmpDir('asrcal');
  try {
    const src = await S.localCopy(sourceKey, dir);
    const env = await audioEnvelope(src, { out: join(dir, 'env.pcm') });
    const out = calibrateSentences(sentences, env);
    const moved = out.filter((x, i) => Math.abs(Number(x.end) - Number(sentences[i].end)) > 0.15);
    if (moved.length) ctx.log(`句子边界按声音停顿校准了 ${moved.length} 处（例如第 1 句 ${Number(sentences[0].end).toFixed(2)}s → ${Number(out[0].end).toFixed(2)}s）`);
    return out;
  } catch (e) { ctx.warn(`句子边界没校准，用识别出来的时间：${e.message}`); return sentences; }
  finally { S.rmTmp(dir); }
}

export function pickShotFrames(shot, mode = 'auto') {
  const available = ['first', 'mid', 'last'].filter((k) => shot?.keyframes?.[k]);
  if (!available.length) return [];
  const duration = Number(shot?.duration ?? shot?.durationSec ?? 0);
  const kind = ['1', '2', '3'].includes(String(mode)) ? String(mode) : duration <= 1.5 ? '1' : duration <= 4 ? '2' : '3';
  let out;
  if (kind === '3') out = available;
  else if (kind === '1') out = available.includes('mid') ? ['mid'] : [available[0]];
  else {
    out = ['first', 'last'].filter((k) => available.includes(k));
    if (out.length < 2) { const extra = available.find((k) => !out.includes(k)); if (extra) out.push(extra); }
  }
  return ['first', 'mid', 'last'].filter((k) => out.includes(k));
}

/** 分离出来的伴奏能不能用（2026-12-08 拍板 M8）；阈值集中在这里，真片抽检后再调 */
export const BGM_CHECK = { maxDurationDiffSec: 0.5, minMeanDb: -45, maxResidueRatio: 0.3, maxCommonChars: 8 };

/**
 * 分轨后的三项检查（纯函数，好测）：时长要对得上、不能是接近静音、不能残留人声。
 * 残留人声：认出的字数 ≥ 原口播字数的 30%，或者和原口播有连续 ≥8 个字相同（说明原口播被叠进来了）。
 * @returns {{ok: boolean, reason: string}}
 */
export function checkSeparatedBgm({ duration, srcDuration, meanDb = null, residueText = '', transcriptText = '' }) {
  // 检查做不了 = 不用（R9-6 H3）：时长 / 音量探测失败一律按不过关处理
  if (!Number.isFinite(Number(duration)) || !Number.isFinite(Number(srcDuration))) return { ok: false, reason: '时长不对' };
  if (Math.abs(Number(duration) - Number(srcDuration)) > BGM_CHECK.maxDurationDiffSec) return { ok: false, reason: '时长不对' };
  if (meanDb === null || meanDb === undefined || !Number.isFinite(Number(meanDb))) return { ok: false, reason: '检查没完成' };
  if (Number(meanDb) < BGM_CHECK.minMeanDb) return { ok: false, reason: '几乎没声音' };
  const resLen = [...String(residueText || '').replace(/\s/g, '')].length;
  const srcLen = [...String(transcriptText || '').replace(/\s/g, '')].length;
  if (srcLen) {
    if (resLen >= BGM_CHECK.maxResidueRatio * srcLen) return { ok: false, reason: '残留人声' };
    if (longestCommonSubstring(String(residueText || ''), String(transcriptText || '')) >= BGM_CHECK.maxCommonChars) return { ok: false, reason: '残留人声' };
  }
  return { ok: true, reason: '' };
}

/**
 * 这条视频到底有没有人说话（2026-12-15）：`hasAudio` 只代表「有音轨」，只有背景音乐的爆款一样有音轨，
 * ASR 会把音乐里糊出来的声音认成一句话。之前把它当口播 → 硬写文案 + 硬配音（客户反馈的核心问题）。
 * 这里先按「说了多久、说得多密」判一次（便宜、确定）；AI 拆解汇总后还会复核一次（见 combineSpeech）。
 * 判定原则：宁可少配口播也不能硬塞 —— 任一环节说没有口播，就不生成口播、不配音。
 */
// singRate / longLine：像在唱歌（2026-12-17）——说话每秒 4～5 个字，唱歌一般 1.5～3 个字、一句拖很长。
//   实测：古风 BGM「忽然像满地残花…奈何桥畔无影梦」被认成 1 句、3.7~14.8 秒、每秒 2 个字，旧规则只卡 1.2 → 误判成口播硬配音。
export const SPEECH_JUDGE = { singleMinCoverage: 0.4, multiMinCoverage: 0.2, minRate: 1.2, maxRate: 9, singRate: 2.8, longLineSec: 8, longLineRate: 3.5 };

/**
 * @param {{text:string,start:number,end:number}[]} sentences ASR 结果
 * @param {number} durationSec 全片时长
 * @returns {{present:boolean, reason:string, coverage?:number, sentences?:number, charsPerSec?:number}}
 */
export function speechVerdict(sentences, durationSec, { hasAudio = true } = {}) {
  if (!hasAudio) return { present: false, reason: '原视频没有声音' };
  const list = (Array.isArray(sentences) ? sentences : []).filter((s) => String(s?.text ?? '').trim());
  if (!list.length) return { present: false, reason: '没识别到口播' };
  const total = Number(durationSec) > 0 ? Number(durationSec) : 0;
  const spoken = list.reduce((a, s) => a + Math.max(0, Number(s.end || 0) - Number(s.start || 0)), 0);
  const coverage = total > 0 ? Math.min(1, spoken / total) : 0;
  const chars = list.reduce((a, s) => a + zhLength(s.text), 0);
  const rate = spoken > 0 ? chars / spoken : 0;
  const base = { coverage: Math.round(coverage * 100) / 100, sentences: list.length, charsPerSec: Math.round(rate * 10) / 10 };
  // 只认出零碎一句、还占不到半片：典型是音乐里糊出来的一句，不是口播
  if (list.length === 1 && coverage < SPEECH_JUDGE.singleMinCoverage) return { present: false, ...base, reason: '只认出零碎一句，像是音乐里的声音' };
  // 认出来好几句但断断续续：也不成口播
  if (list.length > 1 && coverage < SPEECH_JUDGE.multiMinCoverage) return { present: false, ...base, reason: '认出的话断断续续，不成口播' };
  // 说话速度离谱（太快/太慢）同样按音乐里的声音处理
  if (!(rate >= SPEECH_JUDGE.minRate && rate <= SPEECH_JUDGE.maxRate)) return { present: false, ...base, reason: '说话的密度不对，像是音乐里的声音' };
  // 像在唱歌：字太慢，或者一句连续拖了很久还说得慢（说话会在停顿处断句，唱歌一句能拖十几秒）
  const longest = Math.max(...list.map((s) => Math.max(0, Number(s.end || 0) - Number(s.start || 0))));
  if (rate < SPEECH_JUDGE.singRate) return { present: false, ...base, reason: `每秒只有 ${base.charsPerSec} 个字，像是歌词不是说话` };
  if (longest >= SPEECH_JUDGE.longLineSec && rate < SPEECH_JUDGE.longLineRate) return { present: false, ...base, reason: `一句拖了 ${Math.round(longest)} 秒，像是在唱歌不是说话` };
  return { present: true, ...base, reason: `识别到 ${list.length} 句口播，占全片 ${Math.round(coverage * 100)}%` };
}

/**
 * 规则判定 + AI 拆解复核，合起来决定这条视频有没有口播。
 * AI 说没有 → 没有（AI 看得到语义，能认出「音乐里糊出来的一句话」）；规则说没有 → 也没有。
 * @param {object} det speechVerdict 的结果
 * @param {{hasSpeech?: boolean, reason?: string}} model analysis.narration
 */
export function combineSpeech(det, model) {
  const d = det || { present: false, reason: '没判断' };
  if (model && model.hasSpeech === false) {
    return { present: false, reason: String(model.reason || 'AI 判断这条视频没有人说话').slice(0, 80), by: 'model', rule: d };
  }
  return { ...d, by: 'rule' };
}

export function speechIn(shot, sentences) {
  return sentences.filter((g) => { const ov = Math.min(shot.end, g.end) - Math.max(shot.start, g.start); return ov > 0.5 * Math.max(0.01, g.end - g.start); }).map((g) => g.text).join('');
}

/**
 * 把 AI 给的 structure 规整成「有确定时间范围的段落列表」。
 * AI 可能只给 shotIndexes（旧格式）、时间范围不连续、超出片长、或首尾没对齐；
 * 这里统一修好：夹到 0~total、按 start 排序、丢掉不合法项、补齐首尾空隙。
 * 无论如何都不能让分段逻辑拿到脏数据（脏数据会切出重叠段或丢画面）。
 * @returns {{start:number,end:number,part?:string,purpose?:string}[]}
 */
export function normalizeStructure(structure, total) {
  const dur = Number(total);
  if (!Array.isArray(structure) || !(dur > 0)) return [];
  const items = [];
  for (const x of structure) {
    const start = Number(x?.start);
    const end = Number(x?.end);
    // 只接受有明确时间范围的段；只有 shotIndexes 的旧格式在这里无法定位，交给句子断点兜底
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    const s = Math.max(0, Math.min(dur, start));
    const e = Math.max(0, Math.min(dur, end));
    if (e - s < 0.5) continue;
    items.push({ start: s, end: e, part: x?.part, purpose: x?.purpose });
  }
  if (!items.length) return [];
  items.sort((a, b) => a.start - b.start);
  // 修掉重叠：后一段的 start 至少不早于前一段的 end
  for (let i = 1; i < items.length; i++) if (items[i].start < items[i - 1].end) items[i].start = items[i - 1].end;
  // 补齐首尾：第一段从 0 起、最后一段到片尾
  items[0].start = 0;
  items[items.length - 1].end = dur;
  return items.filter((x) => x.end - x.start >= 0.5);
}

/**
 * 原片背景音乐：分离 → 三项检查 → 过关才用（2026-12-08 拍板 P3 / R9-6 H3 fail-closed）。
 * 返回 { key } 或 { key: null, fallback }；任何一项检查做不了都当不过关，回退节奏相近的音乐。
 * deps 只为测试注入桩（默认用 @lj/media 的 probe / meanVolume）。
 */
export async function separateBgm(S, ctx, { manifest, meta, prefix, sentences }, deps = { probe, meanVolume }) {
  const sep = S.providers.audioSep;
  if (!meta.hasAudio) return { key: null, fallback: '原片没有声音' };
  if (!sep?.enabled) {
    ctx.log(`原片音乐没有分轨：${sep?.reason || '未启用'}，成片用节奏相近的音乐`);
    return { key: null, fallback: sep?.reason || '未启用' };
  }
  const dir = S.tmpDir('sep');
  try {
    const src = await S.localCopy(manifest.sourceKey, dir);
    const r = await sep.separate({ file: src, url: S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(manifest.sourceKey), out: `${dir}/bgm.m4a`, durationSec: meta.duration });
    if (!r?.file) return { key: null, fallback: '分轨失败' };
    S.recordCost(ctx, r.cost, { kind: 'audio', note: '分离原片背景音乐', label: '看原视频' });
    // 先放到临时位置，检查过关才作为成片的背景音乐
    const checkKey = `${prefix}_bgm_check.m4a`;
    await S.putFile(checkKey, r.file);
    const { duration } = await deps.probe(r.file).catch(() => ({ duration: null }));
    const meanDb = await deps.meanVolume(r.file).catch(() => null);
    // 对伴奏做一次转文字：认出原口播就说明人声没分干净（花费按「看原视频」计）
    let residueText = '';
    try {
      const tr = await S.providers.asr.transcribe({ url: S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(checkKey), durationSec: meta.duration, meta: { purpose: 'bgmCheck', durationSec: meta.duration } });
      S.recordCost(ctx, tr.cost, { kind: 'asr', note: '检查伴奏里有没有残留人声', label: '看原视频' });
      residueText = (tr.sentences || []).map((x) => x.text).join(' ');
    } catch (e) {
      // 检查做不了就不敢用（P3 红线：不能把原口播叠进成片）
      ctx.warn(`伴奏检查没做成，成片改用节奏相近的音乐：${e.message}`);
      return { key: null, fallback: '检查没完成' };
    }
    const check = checkSeparatedBgm({ duration, srcDuration: meta.duration, meanDb, residueText, transcriptText: sentences.map((x) => x.text).join(' ') });
    if (!check.ok) {
      // D85：不再悄悄换成别的音乐。分出来的这段留着（checkKey），合成前告诉客户原因，由客户选：仍然用它 / 上传音乐 / 不要音乐
      ctx.warn(`分出来的伴奏不能直接用（${check.reason}），合成前会请你选一下用什么音乐`);
      return { key: null, fallback: check.reason, checkKey };
    }
    const key = `${prefix}_bgm.m4a`;
    await S.putFile(key, r.file);
    return { key };
  } catch (e) {
    ctx.warn(`原片背景音乐没分出来，改用节奏相近的音乐：${e.message}`);
    return { key: null, fallback: '分轨失败' };
  } finally { S.rmTmp(dir); }
}

export function analyzeHandler(S) {
  return {
    concurrency: 3,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const bm = S.db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=?', ctx.payload.benchmarkId, p.id);
      if (!bm) throw new NonRetryableError(ERR.BAD_INPUT, '对标不存在');
      const item = j(bm.item, {});
      const prefix = `${S.keyPrefix(p.account_id, p.id)}/bm_${item.id}`;
      S.updateProject(p.id, { selected_benchmark_id: bm.id, stage: 'analysis' });
      S.db.run("UPDATE benchmarks SET status=CASE WHEN id=? THEN 'selected' ELSE 'candidate' END WHERE project_id=?", bm.id, p.id);

      // 1. 下载 + 本地处理 + 上传（客户端；手动上传的文件在服务端处理）
      const manifest = await ctx.step('prep', async () => {
        // M5：确认页的「存原视频」/ 后台预取还在跑（同一条对标）→ 等它存好再用，不让客户端再下一次；它失败了 / 等太久才回退
        const waiting = [];
        const fj = S.flow.activeBenchmark?.(p.id, ['fetch_source', 'prefetch_benchmark'], bm.id);
        if (fj) waiting.push(fj);
        if (waiting.length) {
          const latest = j(S.db.get('SELECT item FROM benchmarks WHERE id=?', bm.id)?.item, {}) || {};
          const oldest = Math.min(...waiting.map((x) => x.created_at || now()));
          const tooLong = now() - oldest > 20 * 60e3;
          if (!latest.saved?.key && !latest.saved?.failed && !tooLong) ctx.yield(S.cfg.providerMode === 'mock' ? 300 : 5000, '等原视频存好');
          if (!latest.saved?.key) for (const w of waiting) { try { S.queue.cancel(w.id); } catch (_) {} } // 要回退客户端/自己下载了，取原片那次不用再重试
          Object.assign(item, latest);
        }
        // 红狐主通道：还没存好原视频就先在服务端拿无水印原片转存，然后走下面的服务端处理（不用客户端下载）
        if (!item.sourceKey && !item.saved?.key && typeof S.useRedfox === 'function' && S.useRedfox(item.platform || 'douyin')) {
          try {
            ctx.progress(0.03, '正在存原视频');
            const rf = await S.redfox.downloadToStorage(item, prefix, S.storage);
            const saved = { key: rf.key, coverKey: rf.coverKey || null, at: now(), via: 'redfox' };
            patchBenchmarkItem(S, bm.id, (cur) => ({ ...cur, ...stripAgentItem(rf.item), saved }));
            Object.assign(item, stripAgentItem(rf.item), { saved });
          } catch (e) { ctx.warn(`红狐下载原视频失败，改用电脑客户端下载：${e.message}`); }
        }
        // 已经存好的原视频（确认要求页下载的 / 客户自己上传的）直接在服务端处理，不再让客户端下载一次（2026-12-09 决定 4）
        if (item.sourceKey || item.saved?.key) {
          ctx.progress(0.05, item.sourceKey ? '处理你上传的对标视频' : '处理已经存好的原视频');
          const { prepVideo, uploadPrep } = await import('../../../client/src/agent/prep.js');
          const dir = S.tmpDir('prep');
          try {
            const src = await S.localCopy(item.sourceKey || item.saved.key, dir);
            const prep = await prepVideo(src, { workDir: dir, onProgress: (x) => ctx.progress(0.1, x.text) });
            return await uploadPrep(prep, { source: src, prefix, upload: (k, buf) => S.storage.put(k, buf) });
          } finally { S.rmTmp(dir); }
        }
        ctx.progress(0.05, '你的电脑正在下载对标视频（用你已登录的抖音会话）');
        const m = await S.bridge.call(p.account_id, 'media.downloadAndPrep', { platform: item.platform || 'douyin', item, prefix },
          { jobId: ctx.job.id, timeoutMs: 20 * 60e3, offlineGraceMs: 60000, idempotencyKey: `${ctx.job.id}:prep`, onProgress: (x) => x?.text && ctx.progress(0.1 + 0.2 * (x.ratio || 0), x.text) });
        // 客户端回来的每个存储路径都必须在本作品目录下（不能指到别人的文件）；item 里不收 sourceKey / saved
        const own = S.keyPrefix(p.account_id, p.id);
        const keys = [m?.sourceKey, m?.coverKey, ...(m?.shots || []).flatMap((x) => Object.values(x?.keyframes || {})), ...(m?.segments || []).map((x) => x?.clipKey)].filter((k) => k != null);
        if (!ownKey(m?.sourceKey, own) || keys.some((k) => !ownKey(k, own))) throw new NonRetryableError(ERR.BAD_INPUT, '原视频的存储路径不对，请重新开始');
        return { ...m, item: m.item ? stripAgentItem(m.item) : m.item };
      });
      // M5：重读最新再合并；saved 以库里为准（确认页那次可能刚存好）
      if (manifest.item) patchBenchmarkItem(S, bm.id, (cur) => ({ ...cur, ...manifest.item, ...(cur.saved ? { saved: cur.saved } : {}) }));
      const meta = manifest.meta;
      ctx.log(`视频 ${meta.duration} 秒，${manifest.shots.length} 个镜头；分段等 AI 看懂内容后按语义决定`);

      // 2. ASR（字级时间戳）
      ctx.progress(0.35, '识别原视频的口播');
      S.precheck(p, 0.01, '看原视频');
      const sentences0 = await ctx.step('asr', async () => {
        if (!meta.hasAudio) { ctx.log('原视频没有声音，跳过口播识别'); return []; }
        const url = S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(manifest.sourceKey);
        const r = await S.providers.asr.transcribe({ url, durationSec: meta.duration, meta: { durationSec: meta.duration, shots: manifest.shots } });
        S.recordCost(ctx, r.cost, { kind: 'asr', note: '口播转写', label: '识别原视频口播' });
        return r.sentences;
      });
      // 2.0.1 句子边界按声音里的停顿校准（D95）：ASR 的句子时间常常偏晚一截，按它切段会把下一句的开头带进参考视频
      const sentences = await ctx.step('asr_cal', () => calibrateBySilence(S, ctx, sentences0, manifest.sourceKey));
      ctx.log(`识别到 ${sentences.length} 句口播：${sentences.map((s) => s.text).join(' / ').slice(0, 80)}`);
      // 2.1 到底有没有人说话（只有背景音乐的视频也会被 ASR 糊出一句）：先按规则判一次，AI 拆解后再复核
      const speechDet = speechVerdict(sentences, meta.duration, { hasAudio: meta.hasAudio });
      ctx.log(`口播判断：${speechDet.present ? '有口播' : '没有口播'}（${speechDet.reason}）`);

      // 2.5 原片背景音乐（2026-12-08 拍板 P3）：分离出来、检查过关才用；否则成片用节奏相近的可商用音乐。
      // 任何情况下都不会把原片音轨整段当背景音乐（只有分轨出来的伴奏、且过了检查才会被用）。
      const bgmStep = await ctx.step('bgm', () => { S.precheck(p, 0.1, '看原视频'); return separateBgm(S, ctx, { manifest, meta, prefix, sentences }); });
      // 兼容旧版（这里以前存的是 key 字符串；排队中的老任务恢复时可能是字符串）
      const bgm = typeof bgmStep === 'string' ? { key: bgmStep } : (bgmStep || { key: null });
      const bgmKey = bgm.key || null;

      // 3. 视觉逐镜头标注
      const shots = [];
      for (const sh of manifest.shots) {
        ctx.progress(0.4 + 0.4 * (sh.index / manifest.shots.length), `正在看原视频 ${sh.index + 1}/${manifest.shots.length}`);
        const framesSent = pickShotFrames(sh, S.cfg.vision.shotFrames);
        const vision = await ctx.step(`vision:${sh.index}`, async () => {
          const dir = S.tmpDir('kf');
          try {
            const imgs = [];
            for (const k of framesSent) imgs.push({ url: await S.dataUrlOfKey(sh.keyframes[k], dir), label: FRAME_LABEL[k] });
            const speech = speechIn(sh, sentences);
            const out = await S.llm(ctx, 'shotVision', { shot: sh, speech, productHint: p.product?.name || p.brief || '', frameLabels: framesSent.map((k) => FRAME_LABEL[k]) }, { vision: true, images: imgs, meta: { hasFace: sh.index % 2 === 0, hasProduct: true, framesSent } });
            return { ...out, framesSent };
          } catch (e) {
            if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
            ctx.warn(`镜头 ${sh.index + 1} 没看清，先按默认处理：${e.message}`); return { shotType: '未知', faceVisible: true, productVisible: true, action: '', error: e.message, framesSent }; }
          finally { S.rmTmp(dir); }
        });
        shots.push({ ...sh, speech: speechIn(sh, sentences), vision });
      }

      // 3.2 标题/花字的实际出现时间（2026-12-17）：三帧推算的时间在长镜头里会长出好几十秒，这里用代码量一遍（不花钱）
      const spans = await ctx.step('textTiming', () => measureTextSpans(S, ctx, { sourceKey: manifest.sourceKey, shots }));
      for (const [id, sp] of Object.entries(spans || {})) {
        const [si, k] = id.slice(1).split('_').map(Number);
        const vt = shots.find((x) => x.index === si)?.vision?.texts?.[k];
        if (vt) vt.span = sp;
      }

      // 3.5 全片风格锚（P7）：均匀抽几帧看整体气质、剪辑节奏和文字排版习惯，给全片一套统一的样式
      ctx.progress(0.86, '正在看原视频');
      const styleData = await ctx.step('style', async () => {
        const allShots = manifest.shots || [];
        const frames = allShots.map((sh) => ({ shot: sh, key: sh.keyframes?.mid || sh.keyframes?.first })).filter((x) => x.key);
        const want = Math.max(3, Math.min(10, S.cfg.vision.styleFrames || 6));
        const n = Math.min(want, frames.length);
        const picked = [];
        for (let i = 0; i < n; i++) picked.push(frames[n === 1 ? 0 : Math.round((i * (frames.length - 1)) / (n - 1))]);
        const uniq = picked.filter((x, i) => picked.findIndex((y) => y.key === x.key) === i);
        if (!uniq.length) return null;
        const dir = S.tmpDir('style');
        try {
          const images = [];
          for (const x of uniq) images.push({ url: await S.dataUrlOfKey(x.key, dir), label: `${x.shot.start.toFixed(1)}s` });
          const avgShotSec = allShots.reduce((s, x) => s + x.duration, 0) / Math.max(1, allShots.length);
          return await S.llm(ctx, 'styleAnchor', { shotCount: allShots.length, avgShotSec, durationSec: meta.duration, texts: collectTexts(shots), frameTimes: uniq.map((x) => x.shot.start) }, { vision: true, images, label: '看原视频' });
        } catch (e) {
          if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) throw e;
          ctx.warn(`整体气质没看出来，先用统一的默认样式：${e.message}`);
          return null;
        } finally { S.rmTmp(dir); }
      });

      // 3.6 看穿搭（2026-12-17）：变装视频原片有好几套衣服，要先分清「每套出现在哪」，后面才能让客户逐套指定穿哪件。
      //     先用免费规则判断像不像换装，像才花一次看图的钱；出错只记一句，不挡看原视频。
      ctx.progress(0.88, '正在看原视频');
      const looks0 = await ctx.step('looks', () => detectLooks(S, ctx, { item, manifestItem: manifest.item, shots, industry: p.industry, sourceKey: manifest.sourceKey, duration: meta.duration, prefix }));
      // 换装点对齐到原片真实的转场帧（不花钱，ffmpeg 量帧差）：整条生成时模型照提示词里的时间换装，时间要准到帧
      let looks = await ctx.step('looks_snap', () => snapLooks(S, ctx, looks0, manifest.sourceKey));
      // 卡点变装（换得多、每套很短）：整条一次交给视频模型生成，不切段（2026-12-18 D94）
      const outfitWhole = !timeline0(S, p) && isBeatOutfit(looks, meta.duration, { enabled: S.cfg.video?.outfitWhole !== false });
      if (!outfitWhole && timeline0(S, p) && looks?.detected) { ctx.log('用你自己的口播稿：按口播做，不按换装分段'); looks = { ...looks, detected: false }; }
      if (outfitWhole) ctx.log(`卡点变装：${looks.items.length} 套、每套很短，整条一次生成（先出造型方案和定妆照给你确认）`);
      if (looks.detected) ctx.log(`这是${looks.kind}视频：原片换了 ${looks.items.length} 套衣服（${looks.items.map((x) => `第${x.id}套 ${x.desc}${x.role === '变装前' ? '·变装前' : ''}`).join('；')}），换装点 ${looks.changes.map((c) => `${c.at.toFixed(1)}s${c.approx ? '(约)' : ''}`).join('、')}`);
      else if (!looks.skipped) ctx.log(`穿搭：${looks.reason}`);

      // 4. LLM 汇总（钩子、节奏、结构）
      ctx.progress(0.9, '正在整理原视频的钩子、节奏、结构');
      const analysis = await ctx.step('analysis', () => S.llm(ctx, 'analysis', { goal: p.goal, item: { ...item, ...(manifest.item || {}) }, shots, transcript: sentences, durationSec: meta.duration, speechDet, looks: looks.detected ? looks : null }, { model: S.cfg.llm.models.analysis }));

      // 4.5 按 AI 认定的段落边界切生成段（这是分段真正该发生的地方）
      // 旧顺序是「先按 5 秒机械切段 → 再让 AI 看」，单镜头视频会被均分成一堆一模一样的小段，
      // 每段拿到的画面和编辑指令都重复。正确顺序是「AI 先看懂全文 → 由内容决定边界 → 再切物理片段」。
      // 4.4 口播长度适配（2026-12-17）：客户 @文案 了自己的口播稿 → 按 5 字/秒估多长；
      //     比原片短很多就按句截取原片前段，只分段、只生成这一段（截点之后不看、不切、不花钱）；
      //     比原片长就原片全长照做，多出来的等配音好了从最后一段尾帧续拍。
      const timeline = analysisTimeline(S, S.project(p.id), { total: meta.duration, sentences, shots: manifest.shots });
      const useLen = timeline?.mode === 'cut' ? timeline.cutAt : meta.duration;
      if (timeline) ctx.log(`口播稿 ${timeline.chars} 字，约 ${timeline.estSec.toFixed(1)} 秒；原片 ${meta.duration.toFixed(1)} 秒 → ${timeline.mode === 'cut' ? `只用原片前 ${timeline.cutAt.toFixed(1)} 秒` : timeline.mode === 'extend' ? `片尾续拍约 ${timeline.extendSec.toFixed(1)} 秒` : '原片全长'}`);
      const segments = await ctx.step('semantic', async () => {
        const inRange = (x) => x.start < useLen - 0.05;
        const clip = (x) => ({ ...x, end: Math.min(x.end, useLen), duration: Math.min(x.end, useLen) - x.start });
        const shotsUse = useLen < meta.duration ? manifest.shots.filter(inRange).map(clip) : manifest.shots;
        const parts = normalizeStructure(analysis?.structure, meta.duration).filter(inRange).map(clip);
        const sentUse = sentences.filter((x) => x.end <= useLen + 0.05);
        const hardCuts = looks.detected ? looks.changes.map((c) => c.at).filter((t) => t < useLen) : [];
        let plan = outfitWhole
          ? [{ start: 0, end: useLen, duration: useLen, shotIndexes: shotsUse.map((x) => x.index), part: '卡点变装（整条一次生成）' }]
          : planSemanticSegments(shotsUse, { parts, sentences: sentUse, total: useLen, max: SEMANTIC_MAX_SEC, min: SEMANTIC_MIN_SEC, hardCuts });
        // 口播作品（D95）：分段边界吸附到句子之间的停顿，不在一句话中间切（参考视频里不能带着下一句的开头）
        const speech0 = timeline ? { present: true } : combineSpeech(speechDet, analysis?.narration);
        if (!outfitWhole && speech0.present && sentUse.length > 1 && plan.length > 1) {
          const before = plan.map((x) => `${x.start.toFixed(1)}-${x.end.toFixed(1)}`).join(' ');
          plan = snapSegmentsToSentences(plan, sentUse, { minSec: S.cfg.video?.minGenSec ?? 2, total: useLen });
          const after = plan.map((x) => `${x.start.toFixed(1)}-${x.end.toFixed(1)}`).join(' ');
          if (after !== before) ctx.log(`口播：分段边界挪到句子说完的地方（${before} → ${after}）`);
        }
        // 用自己口播稿的作品：相邻段合并成大段（每段一次生成，接缝越少越顺；D97）
        const chunkMax = S.cfg.video?.speechChunkMaxSec ?? 20;
        if (!outfitWhole && timeline && plan.length > 1 && chunkMax > 0) {
          const n0 = plan.length;
          plan = mergeSpeechChunks(plan, { maxSec: chunkMax });
          if (plan.length < n0) ctx.log(`口播：${n0} 段合并成 ${plan.length} 大段（每段不超过 ${chunkMax} 秒，一段一次生成，接缝更少）`);
        }
        // 太长的段在句子之间拆开（一次生成超过 20 秒口播容易乱，D98）
        if (!outfitWhole && timeline && chunkMax > 0) {
          const n1 = plan.length;
          plan = splitLongChunks(plan, sentUse, { maxSec: chunkMax, minSec: SEMANTIC_MIN_SEC });
          if (plan.length > n1) ctx.log(`口播：太长的段在句子之间拆开（${n1} → ${plan.length} 段，每段尽量不超过 ${chunkMax} 秒）`);
        }
        if (plan.length) {
          ctx.log(`按内容切成 ${plan.length} 段：${plan.map((s) => `${s.start.toFixed(1)}-${s.end.toFixed(1)}s${s.part ? `(${s.part})` : ''}`).join(' / ')}`);
        } else {
          // AI 没给出可用的段落边界：退回按镜头 + 时长机械切，保证后面还有段可用（不能一段都没有）
          ctx.warn('没拿到内容段落边界，先按镜头和时长切');
          plan = planSegments(shotsUse, { max: S.cfg.segment.maxSec, min: S.cfg.segment.minSec, total: useLen });
          ctx.log(`按镜头切成 ${plan.length} 段`);
        }
        if (!plan.length) return [];
        // 无论走哪条路，片段都要按最终边界重新切：客户端预处理已经不再切段了，
        // 旧任务里预制的那几段边界也和现在不同，直接复用会拿错画面。
        const dir = S.tmpDir('semseg');
        try {
          const src = await S.localCopy(manifest.sourceKey, dir);
          const out = [];
          for (const [i, s] of plan.entries()) {
            ctx.progress(0.9 + 0.08 * (i / plan.length), `按内容切第 ${i + 1}/${plan.length} 段`);
            const file = join(dir, `sem_${String(i).padStart(2, '0')}.mp4`);
            let clipKey = null;
            try {
              // 短于生成下限的段（卡点变装每套约 0.5 秒）：以这一段为中心从原片多取一截当参考，生成后只留这一段自己的时间
              const win = refWindow(s, useLen, S.cfg.video?.minGenSec ?? 2);
              if (win) { s.refStart = win.start; s.refEnd = win.end; }
              await cutSegment(src, win ? win.start : s.start, win ? win.end : s.end, file);
              clipKey = `${prefix}/segments/sem_${String(i).padStart(2, '0')}.mp4`;
              await S.putFile(clipKey, file);
            } catch (e) {
              // 切不出来就退回「覆盖这段时间的预制片段」里最长的一条，至少保证这段有画面可用
              const fallback = (manifest.segments || [])
                .filter((m) => m.end > s.start && m.start < s.end)
                .sort((a, b) => (Math.min(b.end, s.end) - Math.max(b.start, s.start)) - (Math.min(a.end, s.end) - Math.max(a.start, s.start)))[0];
              clipKey = fallback?.clipKey || null;
              ctx.warn(`第 ${i + 1} 段切片失败：${e.message}`);
            }
            if (!clipKey) { ctx.warn(`第 ${i + 1} 段（${s.start.toFixed(1)}-${s.end.toFixed(1)}s）没切出可用画面，跳过这一段`); continue; }
            out.push({
              // idx 必须按输出顺序重排：跳过的段不能留空洞，否则 UNIQUE(project_id, idx) 之外的 idx 连续性问题会传到逐段生成
              index: out.length,
              shotIndexes: s.shotIndexes,
              start: s.start,
              end: s.end,
              duration: s.duration,
              ...(s.part ? { part: s.part } : {}),
              ...(s.purpose ? { purpose: s.purpose } : {}),
              ...(s.mixed ? { mixed: true } : {}),
              clipKey,
              ...(s.refStart != null ? { refStart: s.refStart, refEnd: s.refEnd } : {}),
              hasFace: s.shotIndexes.some((x) => shots[x]?.vision?.faceVisible !== false),
            });
          }
          return out;
        } finally { S.rmTmp(dir); }
      });
      if (!segments.length) throw new NonRetryableError(ERR.PROVIDER_ERROR, '这条视频没能切出可用的片段，请换一条对标试试');

      // D98（2026-12-20 用户定）：用自己口播稿的口播作品 → 生成无字版、字由系统照原片加。
      // 先精确记下原片每条字幕 / 标题花字 / 产品标签 / 箭头 / 彩带的位置和时间：生成前按它擦字，合成时按它加字
      let overlays = null;
      if (timeline && !outfitWhole && S.cfg.video?.speechTextMode !== 'model') {
        S.patchSettings(p.id, { textMode: 'plan' });
        ctx.progress(0.985, '正在记下原片上每条字的位置');
        overlays = await ctx.step('overlays', async () => {
          const dir = S.tmpDir('overlays');
          try { return await recordOverlays(S, ctx, { src: await S.localCopy(manifest.sourceKey, dir), end: useLen, dir }); }
          catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS) throw e; ctx.warn(`原片上的字没精确记下来，按大概的位置擦字：${e.message}`); return null; }
          finally { S.rmTmp(dir); }
        });
      }

      // 5. 分镜（segments 已由上面的语义分段得到）
      // hasNarration=false 时下游（写文案 / 配音）一律不生成口播：客户选的是只有背景音乐的视频，就不能硬塞配音
      // 客户给了自己的口播稿：不管原片有没有人说话，都按「有口播」做（稿子要念出来）
      const speech = timeline ? { present: true, reason: '用你自己的口播稿', by: 'custom' } : combineSpeech(speechDet, analysis?.narration);
      if (!speech.present && sentences.length) ctx.log(`按「没有口播」处理（${speech.reason}）：不写口播文案、不配音，成片只配背景音乐`);
      const storyboard = {
        source: { itemId: item.id, durationSec: meta.duration, width: meta.width, height: meta.height, fps: meta.fps, hasAudio: meta.hasAudio, storageKey: manifest.sourceKey, coverKey: manifest.coverKey, bgmKey, bgmFallback: bgm.fallback || '', bgmCheckKey: bgm.checkKey || null },
        // 截短的作品：截点之后原片的字不要
        texts: collectTexts(shots).filter((t) => !timeline || timeline.mode !== 'cut' || t.start < timeline.cutAt),
        transcript: { provider: S.providers.asr.name, sentences },
        // 有没有人说话：写文案 / 配音 / 字幕都以它为准（hasAudio 只代表有音轨，不能拿来判断口播）
        narration: { present: speech.present, reason: speech.reason, by: speech.by, coverage: speech.coverage ?? null, sentences: speech.sentences ?? sentences.length, charsPerSec: speech.charsPerSec ?? null },
        shots, analysis, segments, looks,
        ...(outfitWhole ? { outfitWhole: true } : {}),
        ...(timeline ? { timeline } : {}),
        ...(overlays ? { overlays } : {}),
        // 全片统一的风格锚：画质/剪辑气质/文字样式；旧的 4 个词（色调/光线/构图/氛围）作兜底
        styleAnchor: normalizeStyleAnchor(styleData, analysis?.styleAnchor),
        createdAt: now(),
      };
      S.db.tx(() => {
        S.db.run('DELETE FROM candidates WHERE project_id=?', p.id);
        S.db.run('DELETE FROM segments WHERE project_id=?', p.id);
        for (const s of segments) S.db.run('INSERT INTO segments(id,project_id,idx,start,end,duration,shot_indexes,clip_key,masked_keys,has_face,part,purpose,status,updated_at,look_spans,ref_start,ref_end) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', newId('seg'), p.id, s.index, s.start, s.end, s.duration, s.shotIndexes, s.clipKey, {}, s.hasFace ? 1 : 0, s.part || null, s.purpose || null, 'pending', now(), lookSpansOf(looks, s.start, s.end), s.refStart ?? null, s.refEnd ?? null);
      });
      S.db.run('UPDATE benchmarks SET analysis=? WHERE id=?', analysis, bm.id);
      // 重新看原视频（重试 / 换了对标）：上一次的换装对位作废，按这次看到的重新对
      S.updateProject(p.id, { storyboard, stage: 'assets', look_map: null });
      S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['storyboard'] });
      ctx.progress(1, '原视频看好了');
      return { shots: shots.length, segments: segments.length };
    },
  };
}


/** 量标题/花字的实际出现时间：返回 { 文字id: [开始秒, 结束秒] }；量不了的不返回（退回三帧推算） */
async function measureTextSpans(S, ctx, { sourceKey, shots }) {
  const list = textsToMeasure(shots);
  if (!list.length || !sourceKey) return {};
  const dir = S.tmpDir('txtspan');
  const out = {};
  try {
    const src = await S.localCopy(sourceKey, dir);
    for (const t of list) {
      try {
        // 在整个镜头范围里量（最长 5 分钟），框四周各放大一点，容忍 AI 给的框不太准
        const end = Math.min(t.shotEnd, t.shotStart + 300);
        const box = { x: t.box.x - 0.02, y: t.box.y - 0.01, w: t.box.w + 0.04, h: t.box.h + 0.02 };
        const smp = await regionSamples(src, { start: t.shotStart, end, box, step: 0.5, out: join(dir, `${t.id}.raw`) });
        const run = textRunAround(smp, t.refT);
        if (!run) continue;
        const sp = [Math.max(t.shotStart, run[0]), Math.min(t.shotEnd, run[1])];
        if (sp[1] - sp[0] < 0.3) continue;
        out[t.id] = sp;
        if (Math.abs(sp[0] - t.start) > 0.5 || Math.abs(sp[1] - t.end) > 0.5) ctx.log(`文字「${String(t.text || t.id).slice(0, 16)}」实际出现在 ${sp[0].toFixed(1)}~${sp[1].toFixed(1)} 秒（按抽帧推算是 ${t.start.toFixed(1)}~${t.end.toFixed(1)} 秒）`);
      } catch (e) { ctx.warn(`文字 ${t.id} 的出现时间没量出来，按抽帧推算：${e.message}`); }
    }
  } catch (e) { ctx.warn(`文字出现时间没量出来，按抽帧推算：${e.message}`); }
  finally { S.rmTmp(dir); }
  return out;
}


/**
 * 参考窗口（2026-12-18）：段长不到 minSec（视频模型一次至少生成 2 秒）时，以这一段为中心从原片取 minSec 秒当参考，
 * 两头碰到片头片尾就往另一边挪。返回 { start, end }；段够长返回 null（照旧只切这一段）。
 */
export function refWindow(seg, total, minSec = 2) {
  const d = seg.end - seg.start;
  if (!(d < minSec - 0.01) || !(total > 0)) return null;
  const len = Math.min(minSec, total);
  let a = seg.start - (len - d) / 2;
  a = Math.max(0, Math.min(a, total - len));
  return { start: Math.round(a * 1000) / 1000, end: Math.round((a + len) * 1000) / 1000 };
}

/** 客户 @ 了自己的口播稿（口播作品不走卡点变装整条生成） */
function timeline0(S, p) { return !!(p.mentions?.scripts || []).length; }
