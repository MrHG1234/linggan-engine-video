// 看懂原视频：客户端下载 + ffmpeg 切镜头/抽帧/切段 + 上传 → 服务端 ASR（字级时间戳）→ 视觉逐镜头标注 → LLM 汇总 → 分镜 JSON。
import { join } from 'node:path';
import { readFileSync, copyFileSync } from 'node:fs';
import { id as newId, now, j } from '../db/index.js';
import { AppError, ERR, fixByCaptions, longestCommonSubstring, planSemanticSegments, planSegments, SEMANTIC_MAX_SEC, SEMANTIC_MIN_SEC, zhLength, outfitPrefilter, pickLookFrames, normalizeLooks, lookSpansOf, snapLooksToCuts, markBefore, calibrateSentences, snapSegmentsToSentences, mergeSpeechChunks, splitLongChunks, trimLooks } from '@lj/shared';
import { ffmpeg, probe, meanVolume, cutSegment, extractFrame, toDataUrl, regionSamples, detectCuts, audioEnvelope } from '@lj/media';
import { NonRetryableError, CancelledError } from '../queue/index.js';
import { collectTexts, normalizeStyleAnchor, textsToMeasure, textRunAround, calibrateTexts } from './texts.js';
import { recordOverlays, parseOcr } from './text-plan.js';
import { patchBenchmarkItem, stripAgentItem, ownKey } from './fetch-source.js';
import { analysisTimeline, planShotChunks, talkingHead } from './timeline.js';
import { isBeatOutfit, MAX_LOOK_IMAGES } from './outfit-whole.js';
import { planProductChunks } from './product-whole.js';
import { detectSpeaker, detectVideoTypeCore, judgeVoice, saveVideoTypeAuto, voiceoverOf, VIDEO_TYPE_LABELS } from './video-type.js';
import { mapLimit } from './parallel.js';
import { seedFromPrevious, reuseSource, READ_VERSION } from './reuse.js';

const FRAME_LABEL = { first: '首帧(first)', mid: '中间帧(mid)', last: '尾帧(last)' };

/**
 * 进程内「同一个任务的同一步只跑一次」（2026-12-21）。
 * ctx.step 的检查点要等 fn() 跑完才落库；分轨改成「先起头、拼分镜前才收」之后，
 * 万一主链路在收结果之前抛错（余额不足、汇总失败、切不出段），任务会重试，
 * 而库里的 bgm 还没有 done 记录 —— 于是同一笔分轨再跑一次、再扣一次钱。
 * 这里按 jobId+step 缓存进行中的 promise：重试时直接复用那一次，不重复花钱。
 * 跑完（含失败）即从表里摘掉，不影响下次真正需要重做。
 */
const INFLIGHT = new Map();
function onceStep(ctx, key, fn) {
  const k = `${ctx.job.id}:${key}`;
  const cur = INFLIGHT.get(k);
  if (cur) return cur;
  const p = ctx.step(key, fn);
  INFLIGHT.set(k, p);
  p.then(() => INFLIGHT.delete(k), () => INFLIGHT.delete(k));
  return p;
}

/**
 * 任务级取消闸门（2026-12-22，A7）：主链路终态失败（取消 / 余额不足 / 超上限 / 参数错等不会自动重试的错）时置位，
 * 后台还在跑的 bgm / overlays 在开始下一项（LLM、分轨、转写、ffmpeg）之前检查一下，已置位就直接抛 CancelledError 退出，
 * 不再继续排新任务、继续花钱。可自动重试的错不置位：onceStep 要靠那次还在跑的 promise 给重试复用，避免重复扣费。
 * check() 同时顺手调 ctx.checkCancel()：正在排队的任务被用户取消时，主链路循环也能尽快停。
 */
export function makeAbortGate(ctx) {
  const gate = { aborted: false, reason: '' };
  gate.stop = (reason = '') => { if (!gate.aborted) { gate.aborted = true; gate.reason = String(reason || ''); } };
  gate.isAborted = () => gate.aborted;
  gate.check = () => {
    if (gate.aborted) throw new CancelledError();
    if (typeof ctx?.checkCancel === 'function') {
      try { ctx.checkCancel(); } catch (e) { gate.stop(e?.code || ERR.CANCELLED); throw e; }
    }
  };
  return gate;
}

/**
 * 主链路这个错会不会让任务就此停下（不再自动重试）—— 和 queue.fail 的判断口径一致（2026-12-22）。
 * 只有终态失败才值得去掐后台任务；还能自动重试的错，后台任务跑完的结果重试时 onceStep 直接复用。
 */
export function isTerminalError(e) {
  if (!e) return false;
  if (e?.nonRetryable) return true;
  return [ERR.CANCELLED, ERR.INSUFFICIENT_CREDITS, ERR.CREDIT_CAP, ERR.BAD_INPUT, ERR.PROVIDER_CONFIG, ERR.PROVIDER_REJECT, ERR.CONTENT_BLOCKED].includes(e?.code);
}

/**
 * 帧 dataURL 复用缓存（2026-12-22，B2）：同一次「看原视频」里逐镜头看图已经下载 / 缩放过的帧，风格锚直接复用，
 * 不再重复下载 + 再跑一遍缩放；同一个 key 的并发请求共用同一个 promise。失败不缓存（下次还能重试）。
 */
export function makeFrameCache() {
  const m = new Map();
  const kOf = (key, maxEdge) => `${maxEdge}:${key}`;
  return {
    has(key, maxEdge = 1280) { return m.has(kOf(key, maxEdge)); },
    load(key, maxEdge, fn) {
      const k = kOf(key, maxEdge);
      const hit = m.get(k);
      if (hit) return hit;
      const p = Promise.resolve().then(fn);
      m.set(k, p);
      p.catch(() => { if (m.get(k) === p) m.delete(k); });
      return p;
    },
  };
}

/** 取一帧的 dataURL（先查复用缓存，再走 S.dataUrlOfKey） */
function frameUrl(S, cache, key, dir, maxEdge = 1280) {
  if (!cache) return S.dataUrlOfKey(key, dir, { maxEdge });
  return cache.load(key, maxEdge, () => S.dataUrlOfKey(key, dir, { maxEdge }));
}

/** 帧的展示标签：首/中/尾沿用 FRAME_LABEL，长镜头补帧用「补帧(extraN)」 */
export function frameLabel(k) {
  if (FRAME_LABEL[k]) return FRAME_LABEL[k];
  const m = /^extra(\d+)$/.exec(String(k || ''));
  return m ? `补帧(extra${m[1]})` : String(k);
}

/**
 * 长镜头自适应补帧（2026-12-22，B1）：镜头超过 longShotSec 时只送首/中/尾三帧容易漏掉中间内容，
 * 在已送帧之间的空隙里均匀补抽若干帧（从原视频抽），上限 maxExtra 控制成本；短镜头 / 只送 1 张时返回空（行为不变）。
 * 纯函数：返回按时间升序的 [{ key: 'extra1', t }]，t 始终在 (shot.start, shot.end) 内且避开发送点。
 */
export function planShotExtraFrames(shot, sent = ['first', 'mid', 'last'], { longShotSec = 4, maxExtra = 2 } = {}) {
  const start = Number(shot?.start), end = Number(shot?.end);
  const dur = Number.isFinite(Number(shot?.duration)) ? Number(shot.duration) : end - start;
  const cap = Math.max(0, Math.min(4, Math.floor(Number(maxExtra) || 0)));
  if (!(dur > longShotSec) || !(end > start) || cap <= 0) return [];
  if (!Array.isArray(sent) || sent.length < 2) return [];
  const frac = { first: 0, mid: 0.5, last: 1 };
  const pts = [...new Set(sent.map((k) => frac[k]).filter((x) => x != null))].sort((a, b) => a - b);
  if (pts.length < 2) return [];
  const gaps = [];
  for (let i = 0; i < pts.length - 1; i++) gaps.push({ a: pts[i], b: pts[i + 1], m: 0 });
  // 名额按「当前最宽的子间隔」贪心分配：两个 0.5 间隔各补 1 帧；只有一个大间隔时按三等分补 2 帧
  for (let left = cap; left > 0; left--) {
    const g = gaps.slice().sort((x, y) => (y.b - y.a) / (y.m + 1) - (x.b - x.a) / (x.m + 1))[0];
    if (!g) break;
    g.m++;
  }
  const times = [];
  for (const g of gaps) {
    for (let k = 0; k < g.m; k++) {
      const f = g.a + ((g.b - g.a) * (k + 1)) / (g.m + 1);
      times.push(Math.round((start + dur * f) * 1000) / 1000);
    }
  }
  times.sort((a, b) => a - b);
  return times.map((t, i) => ({ key: `extra${i + 1}`, t: Math.max(start, Math.min(end, t)) }));
}

/**
 * 补帧标签归位（2026-12-22，B1）：shotVision 提示词约定 texts[].frames 只能是 first/mid/last 之一。
 * 模型若把某处文字标到补帧（extraN）上，按补帧的时间位置就近归到首 / 中 / 尾帧，保持下游 collectTexts 的契约不被破坏。
 */
export function normalizeTextFrames(out, extras = [], shot = {}) {
  if (!out || !Array.isArray(out.texts) || !extras?.length) return out;
  const base = ['first', 'mid', 'last'];
  const start = Number(shot.start ?? 0), end = Number(shot.end ?? 0);
  const pos = { first: 0, mid: 0.5, last: 1 };
  for (const e of extras) pos[e.key] = (Number(e.t) - start) / Math.max(0.001, end - start);
  const nearest = (k) => {
    if (base.includes(k)) return k;
    if (pos[k] == null) return null;
    let best = null, bd = Infinity;
    for (const b of base) { const d = Math.abs(pos[b] - pos[k]); if (d < bd) { bd = d; best = b; } }
    return best;
  };
  const texts = out.texts.map((t) => {
    if (!t || !Array.isArray(t.frames)) return t;
    const mapped = [...new Set(t.frames.map((k) => nearest(String(k).replace(/^.*\((first|mid|last|extra\d+)\)$/, '$1'))).filter(Boolean))];
    return mapped.length ? { ...t, frames: mapped } : t;
  });
  return { ...out, texts };
}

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
export async function detectLooks(S, ctx, { item, manifestItem, shots, industry, sourceKey, duration, prefix, srcFile = null, videoType = '' }) {
  // P1-6：用户自选类型只是加速提示，不改变最终事实判断（口播 / 换装仍以识别结果为准）：
  //   talk / product → 跳过换装检测（省掉一次看图调用）；outfit → 跳过基于标题的换装预筛，直接进入换装检测；'' → 保持原样。
  const vt = ['outfit', 'talk', 'voice', 'product'].includes(videoType) ? videoType : '';
  // 标题 / 描述：列表里存的和下载时拿到的都算（两边可能不一样，任一边像换装就看）
  const base = { ...(item || {}), ...(manifestItem || {}) };
  const join2 = (k) => [...new Set([item?.[k], manifestItem?.[k]].filter(Boolean))].join(' ');
  const fullItem = { ...base, title: join2('title'), desc: join2('desc') };
  if (!S.cfg.vision.looks) return { detected: false, reason: 'LOOKS_DETECT=off' };
  if (['talk', 'voice', 'product'].includes(vt)) {
    return { detected: false, reason: `用户选的是${VIDEO_TYPE_LABELS[vt]}，跳过换装检测`, skipped: 'videoType' };
  }
  const pre = vt === 'outfit' ? { run: true, reason: '用户选的是卡点变装' } : outfitPrefilter({ item: fullItem, shots, industry });
  if (!pre.run) return { detected: false, reason: pre.reason, skipped: 'rule' };
  // 已定为卡点变装：抽帧加密（每套常常只有 0.5 秒，0.5 秒一张会漏）
  const frames = pickLookFrames(shots, S.cfg.vision.looksMaxFrames, { sample: !!sourceKey, ...(vt === 'outfit' ? { minStep: 0.3 } : {}) });
  if (frames.length < 2) return { detected: false, reason: '能看的画面不够' };
  const dir = S.tmpDir('looks');
  try {
    // 2026-12-22 提速（A4）：原来 for 循环里逐帧 await 抽帧 / 转 dataURL，帧多（最多 32 帧）时线性变慢；
    // 改成限并发并行，结果仍按 frames 顺序回填（mapLimit 保持输入顺序），每个下标用唯一文件名 look_${i}.jpg 互不冲突。
    // 单帧失败先兜住、等其余帧都结束再抛第一个错：避免 finally 的 rmTmp 和还在写的 ffmpeg 抢目录，错误语义不变。
    let src = null;
    if (frames.some((f) => !f.key)) src = srcFile || await S.localCopy(sourceKey, dir);
    const lookLimit = Math.max(1, Math.min(6, Number(S.cfg.vision?.looksConcurrency) || 4));
    const got = await mapLimit(frames, lookLimit, async (f, i) => {
      try {
        if (f.key) return { image: { url: await S.dataUrlOfKey(f.key, dir, { maxEdge: 384 }), label: f.label } };
        f.file = await extractFrame(src, f.t, join(dir, `look_${i}.jpg`), { width: 384 });
        return { image: { url: await toDataUrl(f.file, { maxEdge: 384 }), label: f.label } };
      } catch (e) { return { error: e }; }
    });
    const bad = got.find((x) => x.error);
    if (bad) throw bad.error;
    const images = got.map((x) => x.image);
    ctx.checkCancel?.();
    const data = await S.llm(ctx, 'looks', { title: fullItem.title || fullItem.desc || '', music: fullItem.music?.title || '', durationSec: duration, shotCount: shots.length,
      // 和逐镜头看图同时跑时还没有穿搭描述：整块不写，别写成「没看到人」误导它
      outfits: shots.some((x) => x.vision) ? shots.map((x) => ({ index: x.index, start: x.start, end: x.end, outfit: x.vision?.outfit || '' })) : [], labels: frames.map((f) => f.label) },
    { vision: true, images, label: '看原视频', meta: { title: fullItem.title || '', frames } });
    const out = normalizeLooks(data, shots, frames, { minConfidence: S.cfg.vision.looksMinConfidence, total: duration, trusted: vt === 'outfit' });
    // 抽出来的帧没有现成的图：把每套的第一帧存下来当缩略图（制作页上要给客户看）
    // 2026-12-25（D103）：同时传（13 套一张一张传要十几秒，后面都在等）
    await mapLimit(out.items || [], 6, async (x) => {
      if (x.thumbKey) return;
      const f = frames.find((y) => y.label === x.thumbLabel && y.file);
      if (f && prefix) { x.thumbKey = `${prefix}/looks/look_${x.id}.jpg`; await S.putFile(x.thumbKey, f.file); }
    });
    return { ...out, prefilter: pre.reason, framesSent: frames.length };
  } catch (e) {
    if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e;
    ctx.warn(`穿搭没看出来，先按一套衣服做：${e.message}`);
    return { detected: false, reason: '看穿搭出错', error: e.message };
  } finally { S.rmTmp(dir); }
}

/**
 * 看穿搭能不能不等逐镜头看图就开始：送的帧放得下、不用靠「穿搭描述变了」来挑（见 pickLookFrames 的 must）。
 * 超过 2 秒的镜头至少送 3 帧，其余每个镜头 1 帧。
 */
export const canLookEarly = (shots = [], max = 32) => shots.length > 0 && shots.reduce((n, s) => n + (s.end - s.start > 2 ? 3 : 1), 0) <= max;

/** 换装点对齐原片转场帧：量帧差找转场（峰值那一帧），出错就用看图认出来的时间 */
export async function snapLooks(S, ctx, looks, sourceKey, srcFile = null) {
  if (!looks?.detected || !looks.changes?.length || !(sourceKey || srcFile)) return looks;
  const dir = S.tmpDir('cuts');
  try {
    const src = srcFile || await S.localCopy(sourceKey, dir);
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
export async function calibrateBySilence(S, ctx, sentences, sourceKey, srcFile = null) {
  if (!Array.isArray(sentences) || sentences.length < 2 || !(sourceKey || srcFile) || S.cfg.providerMode === 'mock') return sentences;
  const dir = S.tmpDir('asrcal');
  try {
    const src = srcFile || await S.localCopy(sourceKey, dir);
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
 * 听声音的结论（D107）盖过按文字猜的：12-25 国风旁白每秒 2.5 个字、句子像诗，规则和 AI 拆解都当成了配乐，结果不写新文案。
 * 听出来是说话 → 有口播（只有零碎一两个字的除外）；是唱歌 / 没有人声 → 没有口播。把握不到七成或没听 → 照旧。
 */
export function applyVoiceKind(det, vk) {
  const d = det || { present: false, reason: '没判断' };
  if (!vk?.voice || !(vk.confidence >= 0.7) || !d.sentences) return d;
  if (vk.voice === 'speech') return d.present || d.coverage >= 0.15 ? { ...d, present: true, by: 'audio', reason: d.present ? d.reason : `听声音是有人在念（${vk.reason || '不是唱歌'}）` } : d;
  return { ...d, present: false, by: 'audio', reason: vk.voice === 'song' ? '听声音是唱的歌，不是说话' : '听声音没有清楚的人声' };
}

/**
 * 规则判定 + AI 拆解复核，合起来决定这条视频有没有口播。
 * AI 说没有 → 没有（AI 看得到语义，能认出「音乐里糊出来的一句话」）；规则说没有 → 也没有。
 * @param {object} det speechVerdict 的结果
 * @param {{hasSpeech?: boolean, reason?: string}} model analysis.narration
 */
export function combineSpeech(det, model) {
  const d = det || { present: false, reason: '没判断' };
  if (d.by === 'audio') return d; // 听过声音了，不再让只看文字的 AI 拆解推翻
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
export async function separateBgm(S, ctx, { manifest, meta, prefix, sentences, srcFile = null, gate = null }, deps = { probe, meanVolume }) {
  const sep = S.providers.audioSep;
  if (!meta.hasAudio) return { key: null, fallback: '原片没有声音' };
  if (!sep?.enabled) {
    ctx.log(`原片音乐没有分轨：${sep?.reason || '未启用'}，成片用节奏相近的音乐`);
    return { key: null, fallback: sep?.reason || '未启用' };
  }
  const dir = S.tmpDir('sep');
  try {
    // 2026-12-22（取消）：主链路已终态失败 / 被取消时，分轨和后面的转写都不再起头（抛 CancelledError 不落检查点，不污染断点）
    gate?.check?.();
    const src = srcFile || await S.localCopy(manifest.sourceKey, dir);
    gate?.check?.();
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
    gate?.check?.();
    try {
      const tr = await S.providers.asr.transcribe({ url: S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(checkKey), durationSec: meta.duration, meta: { purpose: 'bgmCheck', durationSec: meta.duration } });
      S.recordCost(ctx, tr.cost, { kind: 'asr', note: '检查伴奏里有没有残留人声', label: '看原视频' });
      residueText = (tr.sentences || []).map((x) => x.text).join(' ');
    } catch (e) {
      if (e?.code === ERR.CANCELLED) throw e;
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
    if (e?.code === ERR.CANCELLED) throw e;
    // 2026-12-22（取消）：主链路已终态失败 / 取消时，在途分轨因共享临时目录被清理等失败不能落成「分轨失败」的 done 检查点
    if (gate?.isAborted?.()) throw new CancelledError();
    ctx.warn(`原片背景音乐没分出来，改用节奏相近的音乐：${e.message}`);
    return { key: null, fallback: '分轨失败' };
  } finally { S.rmTmp(dir); }
}

/**
 * 同一次「看原视频」里共享的原片本地副本（2026-12-22）：分轨 / 记字 / 切段 / 文字时间 / 穿搭 / 标点都要读同一份原片，
 * 原来每步各自 S.localCopy 下载一遍（30~100MB 的原片重复 6~8 次，而且还是并发地重复拉）。
 * 这里按存储 key 记住第一次下载的 promise：并发的和后续的调用共用同一份只读副本（没有任何步骤会改写它），
 * 任务结束（含出错）统一删除临时目录。
 */
export function makeSharedSource(S) {
  const dir = S.tmpDir('src');
  const memo = new Map();
  const held = new Set();
  return {
    dir,
    get(key) {
      if (!key) return Promise.reject(new Error('缺少原片存储路径'));
      let p = memo.get(key);
      if (!p) {
        p = Promise.resolve().then(() => S.localCopy(key, dir));
        memo.set(key, p);
        p.catch(() => memo.delete(key)); // 下载失败不缓存，下次还能重试
      }
      return p;
    },
    async getOrNull(key) { return key ? this.get(key) : null; },
    /** 后台还在读这份副本的步骤：清掉之前等它们结束，不然读到一半文件没了，会把「没读到」当成结果记下来 */
    hold(p) { held.add(p); p.then(() => held.delete(p), () => held.delete(p)); return p; },
    async settle() { await Promise.allSettled([...held]); },
    cleanup() { try { S.rmTmp(dir); } catch (_) {} },
  };
}

/**
 * D100：这条作品按哪一类做 —— 用户点过的 > 确认页识别好的 > 这里当场识别（复用已经转好的文字，平台承担，不扣积分）。
 * 认不出来返回 key=''，后面照以前的做法（不按类型区分）。
 */
async function resolveVideoType(S, ctx, { p, bm, sentences, meta, sourceKey, srcFile }) {
  const cur = S.project(p.id).settings || {};
  if (cur.videoType) return { key: cur.videoType, by: cur.videoTypeBy || 'user' };
  if (S.cfg.videoTypeAuto === false) return { key: '', by: null };
  const it = j(S.db.get('SELECT item FROM benchmarks WHERE id=?', bm.id)?.item, {}) || {};
  let r = it.videoTypeAuto?.key ? it.videoTypeAuto : null;
  if (!r) {
    try {
      r = await detectVideoTypeCore(S, ctx, { item: it, srcFile, key: sourceKey, sentences, durationSec: meta.duration, hasAudio: meta.hasAudio });
      saveVideoTypeAuto(S, bm.id, r);
    } catch (e) {
      if (e?.code === ERR.CANCELLED) throw e;
      ctx.warn(`视频类型没认出来，按以前的做法：${e.message}`);
      return { key: '', by: null };
    }
  }
  S.patchSettings(p.id, { videoType: r.key, videoTypeBy: 'auto' });
  ctx.log(`视频类型：系统认出是「${VIDEO_TYPE_LABELS[r.key] || r.key}」（${r.reason || ''}）`);
  return { key: r.key, by: 'auto', reason: r.reason || '' };
}

export function analyzeHandler(S) {
  return {
    concurrency: 3,
    async run(ctx) {
      const shared = makeSharedSource(S);
      // 2026-12-22（取消）：主链路终态失败 / 被取消时置位取消闸门，让后台的 bgm / overlays 提前收手（见 makeAbortGate）
      const gate = makeAbortGate(ctx);
      try { return await runAnalyze(S, ctx, shared, gate); }
      catch (e) {
        if (isTerminalError(e)) gate.stop(e?.code || e?.message || '');
        throw e;
      } finally { await shared.settle(); shared.cleanup(); }
    },
  };
}

async function runAnalyze(S, ctx, shared, gate = makeAbortGate(ctx)) {
      // 2026-12-22 提速（B2）：本次「看原视频」的帧 dataURL 复用缓存（逐镜头看图放进来的，风格锚直接取）
      const frameCache = makeFrameCache();
      const p = S.project(ctx.payload.projectId);
      const bm = S.db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=?', ctx.payload.benchmarkId, p.id);
      if (!bm) throw new NonRetryableError(ERR.BAD_INPUT, '对标不存在');
      const item = j(bm.item, {});
      const prefix = `${S.keyPrefix(p.account_id, p.id)}/bm_${item.id}`;
      S.updateProject(p.id, { selected_benchmark_id: bm.id, stage: 'analysis' });
      S.db.run("UPDATE benchmarks SET status=CASE WHEN id=? THEN 'selected' ELSE 'candidate' END WHERE project_id=?", bm.id, p.id);

      // 0. 「再做一条」：上一条看过的原片和结果直接拿来用（D103），后面命中检查点的步骤不再跑、不再扣费
      await seedFromPrevious(S, ctx, p, bm, item, prefix);

      // 1. 下载 + 本地处理 + 上传（客户端；手动上传的文件在服务端处理）
      const manifest = await ctx.step('prep', async () => {
        // M5：确认页的「存原视频」/ 后台预取还在跑（同一条对标）→ 等它存好再用，不让客户端再下一次；它失败了 / 等太久才回退
        // 2026-12-21：原来这里最多干等 20 分钟。线上频发「处理很慢」大多就卡在这一段 ——
        // 预取那边一旦慢/卡住，这边就每 5 秒看一眼、一直等到 20 分钟才肯自己下。
        // 现在只等一小会儿（默认 90 秒，可配 ANALYZE_WAIT_SAVED_SEC）：等不到就取消那次预取、当场自己下。
        const waiting = [];
        const fj = S.flow.activeBenchmark?.(p.id, ['fetch_source', 'prefetch_benchmark'], bm.id);
        if (fj) waiting.push(fj);
        if (waiting.length) {
          const latest = j(S.db.get('SELECT item FROM benchmarks WHERE id=?', bm.id)?.item, {}) || {};
          const oldest = Math.min(...waiting.map((x) => x.created_at || now()));
          const waitMax = Math.max(0, Number(S.cfg.analyze?.waitSavedSec ?? 90)) * 1000;
          const tooLong = now() - oldest > waitMax;
          if (!latest.saved?.key && !latest.saved?.failed && !tooLong) ctx.yield(S.cfg.providerMode === 'mock' ? 300 : 3000, '等原视频存好');
          if (!latest.saved?.key) {
            for (const w of waiting) { try { S.queue.cancel(w.id); } catch (_) {} } // 要回退客户端/自己下载了，取原片那次不用再重试
            if (tooLong) ctx.warn(`原视频存得有点久，不再等了，这里自己下`);
          }
          Object.assign(item, latest);
        }
        // 「再做一条」但上次的结果用不上（规则变了 / 上次没看完）：原片还是上次那份，不用再下
        if (!item.sourceKey && !item.saved?.key && item.reuse) {
          const saved = await reuseSource(S, ctx, p, bm, item, prefix);
          if (saved) Object.assign(item, { saved });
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
            const src = await shared.get(item.sourceKey || item.saved.key);
            const prep = await prepVideo(src, { workDir: dir, onProgress: (x) => ctx.progress(0.1, x.text) });
            return await uploadPrep(prep, { source: src, prefix, upload: (k, buf) => S.storage.put(k, buf) });
          } finally { S.rmTmp(dir); }
        }
        // 2026-12-21：客户端下载这条兜底路原来给 20 分钟，现在默认 10 分钟（可配）。
        // 不在线时不要在这里提前判死：bridge.call 自己会先等 offlineGraceMs（60 秒，客户端短暂掉线/重连能续上），
        // 等不到才抛可重试的 AGENT_OFFLINE（任务进重试队列，用户打开客户端后还能接上）。2026-12-22 审查修正：
        // 之前这里直接抛 NonRetryableError(PROVIDER_ERROR)，既绕过了宽限，也把错误码换成前端认不出的，已去掉。
        ctx.progress(0.05, '你的电脑正在下载对标视频（用你已登录的抖音会话）');
        const clientTimeout = Math.max(60, Number(S.cfg.analyze?.clientPrepSec ?? 600)) * 1000;
        const m = await S.bridge.call(p.account_id, 'media.downloadAndPrep', { platform: item.platform || 'douyin', item, prefix },
          { jobId: ctx.job.id, timeoutMs: clientTimeout, offlineGraceMs: 60000, idempotencyKey: `${ctx.job.id}:prep`, onProgress: (x) => x?.text && ctx.progress(0.1 + 0.2 * (x.ratio || 0), x.text) });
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
      const sentences = await ctx.step('asr_cal', async () => calibrateBySilence(S, ctx, sentences0, manifest.sourceKey, await shared.getOrNull(manifest.sourceKey)));
      ctx.log(`识别到 ${sentences.length} 句口播：${sentences.map((s) => s.text).join(' / ').slice(0, 80)}`);
      // 2.1 到底有没有人说话（只有背景音乐的视频也会被 ASR 糊出一句）：先按规则判一次，AI 拆解后再复核
      //     能听声音的话再听一遍：念的旁白和唱的歌，光看转出来的字分不清（D107；确认页听过的直接用）
      const known = (j(S.db.get('SELECT item FROM benchmarks WHERE id=?', bm.id)?.item, {}) || {}).videoTypeAuto || {};
      const voiceKind = sentences.length && meta.hasAudio ? await ctx.step('voice_kind', async () => known.voiceKind || await judgeVoice(S, ctx, { srcFile: await shared.getOrNull(manifest.sourceKey), durationSec: meta.duration, label: '看原视频' })) : null;
      const speechDet = applyVoiceKind(speechVerdict(sentences, meta.duration, { hasAudio: meta.hasAudio }), voiceKind);
      ctx.log(`口播判断：${speechDet.present ? '有口播' : '没有口播'}（${speechDet.reason}）`);
      // 有没有口播，最后以谁为准：客户自己的稿子 > 客户选了「画外旁白」（转出来有字就算） > 听声音 / 规则 + AI 拆解
      const speechResult = (an, v) => (timeline ? { present: true, reason: '用你自己的口播稿', by: 'custom' }
        : v?.key === 'voice' && sentences.length ? { ...speechDet, present: true, by: 'type', reason: speechDet.present ? speechDet.reason : '你选的是画外旁白' } : combineSpeech(speechDet, an?.narration));
      // 2.2 视频类型（D100）：用户没选、确认页也还没认完的，这里在后台补认一次（和后面的看图同时跑，看穿搭之前收）
      const vtypeJob = onceStep(ctx, 'videoType', async () => resolveVideoType(S, ctx, { p, bm, sentences, meta, sourceKey: manifest.sourceKey, srcFile: await shared.getOrNull(manifest.sourceKey) }));
      vtypeJob.catch(() => {});
      // 2.2.1 人物有没有在开口（D107）：有人说话的才看；看不出来不挡流程，照「人在说」做
      const speakerJob = vtypeJob.then((v) => (v?.key === 'outfit' || !sentences.length || !(speechDet.present || timeline0(S, p)) ? null : onceStep(ctx, 'speaker', async () => {
        const got = (j(S.db.get('SELECT item FROM benchmarks WHERE id=?', bm.id)?.item, {}) || {}).videoTypeAuto?.speaker;
        if (got) return got;
        try { return await detectSpeaker(S, ctx, { srcFile: await shared.getOrNull(manifest.sourceKey), sentences, durationSec: meta.duration, label: '看原视频', free: false }); }
        catch (e) { if ([ERR.CANCELLED, ERR.INSUFFICIENT_CREDITS, ERR.CREDIT_CAP].includes(e?.code)) throw e; ctx.warn(`没看出人物有没有开口，按「人在说」做：${e.message}`); return null; }
      })));
      speakerJob.catch(() => {}); shared.hold(speakerJob);

      // 2.3 已经定为卡点变装的：看穿搭（整条里最慢的一次看图）只要原片画面，不用等逐镜头看图看完，现在就起头（2026-12-25，D103）。
      //     镜头太多、要靠穿搭描述挑帧的不提前（canLookEarly）。用自己的一份原片副本：主链路中途出错会清掉共用的那份，
      //     不能让它抽帧失败后把「没认出换装」记成结果。
      const looksEarly = vtypeJob.then((v) => {
        if (v?.key !== 'outfit' || !S.cfg.vision.looks || !canLookEarly(manifest.shots, S.cfg.vision.looksMaxFrames)) return undefined;
        return onceStep(ctx, 'looks', async () => {
          const dir = S.tmpDir('looksrc');
          try {
            const own = join(dir, 'source.mp4');
            copyFileSync(await shared.get(manifest.sourceKey), own);
            return await detectLooks(S, ctx, { item, manifestItem: manifest.item, shots: manifest.shots, industry: p.industry, sourceKey: manifest.sourceKey, duration: meta.duration, prefix, srcFile: own, videoType: 'outfit' });
          } finally { S.rmTmp(dir); }
        });
      });
      looksEarly.catch(() => {}); // 错误在下面收结果时抛

      // 4.4 口播长度适配（2026-12-17）：客户 @文案 了自己的口播稿 → 按 5 字/秒估多长；
      //     比原片短很多就按句截取原片前段，只分段、只生成这一段（截点之后不看、不切、不花钱）；
      //     比原片长就原片全长照做，多出来的等配音好了从最后一段尾帧续拍。
      // 2026-12-22 提速：timeline 只依赖 ASR 句子和切镜时间，提前到这里算 —— 后面的「记原片文字位置」要用 useLen，
      // 而它和看图 / 拆解毫无关系，可以现在就起头，和后面所有步骤并行（见下面的 overlaysJob）。
      const timeline = analysisTimeline(S, S.project(p.id), { total: meta.duration, sentences, shots: manifest.shots });
      let useLen = timeline?.mode === 'cut' ? timeline.cutAt : meta.duration; // 卡点变装衣服不够时，认完换装还会再截短（outfitTrim）
      if (timeline) ctx.log(`口播稿 ${timeline.chars} 字，约 ${timeline.estSec.toFixed(1)} 秒；原片 ${meta.duration.toFixed(1)} 秒 → ${timeline.mode === 'cut' ? `只用原片前 ${timeline.cutAt.toFixed(1)} 秒` : timeline.mode === 'extend' ? `片尾续拍约 ${timeline.extendSec.toFixed(1)} 秒` : '原片全长'}`);

      // 2.5 原片背景音乐（2026-12-08 拍板 P3）：分离出来、检查过关才用；否则成片用节奏相近的可商用音乐。
      // 任何情况下都不会把原片音轨整段当背景音乐（只有分轨出来的伴奏、且过了检查才会被用）。
      // 2026-12-21 提速：分轨结果只有「合成成片」时才用得到，写文案 / 配音 / 分段都不需要它，
      // 所以不再让它挡住主链路 —— 在这里先起个头，和后面的看图同时跑，拼分镜之前再收结果。
      // 实测这一步平均 81 秒、最慢 122 秒，是原来最长的一步，现在基本被后面的看图时间盖住。
      // 余额预检留在主链路同步做（钱要在花之前查，不能等看图花完了才发现不够）。
      // 用 onceStep 而不是裸 ctx.step：主链路若在收结果前抛错，重试时复用同一次分轨，不重复扣费。
      S.precheck(p, 0.1, '看原视频');
      const bgmJob = onceStep(ctx, 'bgm', async () => separateBgm(S, ctx, { manifest, meta, prefix, sentences, srcFile: await shared.getOrNull(manifest.sourceKey), gate }));
      bgmJob.catch(() => {}); // 先挂空 catch：万一后面某步先抛错，别让这个 promise 变成「未处理的 rejection」

      // 2.6 原片上的字和贴纸（D98，只有用客户口播稿、系统加字的作品才做）：每 0.5 秒一帧 OCR + 看图标类别，
      //     只依赖原片和「这次用到第几秒」，不依赖看图 / 拆解结果。2026-12-22 提速：原来排在所有步骤的最后串行跑，
      //     动辄好几分钟（往往比前面加起来还长）；现在和分轨一样先起头，与看图 / 风格锚 / 穿搭 / 拆解同时跑，拼分镜前再收。
      //     用 onceStep 防止主链路在后面抛错、任务重试时再跑一遍（重复扣 OCR 的钱）。
      //     2026-12-25（D107）：AI 改写文案的口播 / 画外旁白也走无字版（原来只有用自己稿子的才走，AI 改写的字幕样式和原片对不上）。
      //     要等视频类型认出来才知道是不是口播，所以等它；最后发现人物出镜不够、还是走配音的，下面收结果时改回去。
      const canPlan = S.cfg.video?.speechTextMode !== 'model';
      const aiPlan = !timeline && canPlan && S.cfg.video?.speechAi !== false && ['', 'plan'].includes(S.project(p.id).settings?.textMode || '') && S.cfg.textRenderMode !== 'model';
      const planJob = timeline ? Promise.resolve(canPlan) : aiPlan ? vtypeJob.then((v) => v?.key === 'voice' || (v?.key === 'talk' && speechDet.present)) : Promise.resolve(false);
      planJob.catch(() => {});
      // 上一条已经记过、用到的长度也一样 → 直接用（这一步要逐帧读字，最慢能到好几分钟）
      const prevOv = ctx.getStep('overlays_prev');
      const startOverlays = () => onceStep(ctx, 'overlays', async () => {
        if (prevOv?.data && Math.abs(prevOv.useLen - useLen) < 0.02) return prevOv.data;
        const dir = S.tmpDir('overlays');
        try {
          gate.check();
          // 2026-12-22（取消）：recordOverlays 在 text-plan.js 不归这里改；先传一个可选的 aborted 回调（等那边接入），
          // 同时在本地给 S 套一层「取消后不再发新 LLM 请求」的保护（Object.create 继承，不复制 S）。在途请求打断不了，
          // 但后续批次 / OCR 帧会在发出前就被拦下，不再花钱。aborted 后抛 CancelledError（不让半成品落成 done 检查点）。
          const sGuard = Object.create(S);
          sGuard.llm = (c, promptId, params, opts) => { gate.check(); return S.llm(c, promptId, params, opts); };
          const res = await recordOverlays(sGuard, ctx, { src: await shared.get(manifest.sourceKey), end: useLen, dir, aborted: gate.isAborted });
          if (gate.isAborted()) throw new CancelledError();
          return res;
        }
        catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e; ctx.warn(`原片上的字没精确记下来，按大概的位置擦字：${e.message}`); if (gate.isAborted()) throw new CancelledError(); return null; }
        finally { S.rmTmp(dir); }
      });
      let overlaysJob = null;
      if (timeline && canPlan) { S.patchSettings(p.id, { textMode: 'plan' }); overlaysJob = startOverlays(); }
      else if (aiPlan) overlaysJob = planJob.then((yes) => { if (!yes) return null; S.patchSettings(p.id, { textMode: 'plan' }); return startOverlays(); });
      overlaysJob?.catch(() => {}); // 先挂空 catch，等真正要结果时再 await（错误在那里抛）

      // 3. 视觉逐镜头标注（2026-12-21 提速：原来 for 循环一个镜头一个 await，镜头多的片子线性变慢）
      ctx.progress(0.4, '正在看原视频');
      const shots = await mapLimit(manifest.shots, Math.max(1, Math.min(6, S.cfg.vision?.shotConcurrency ?? 3)), async (sh) => {
        gate.check(); // 2026-12-22（取消）：排队中的镜头被取消时不再起新镜头；检查点命中的镜头也照样检查（ctx.step 命中缓存时不查取消）
        const framesSent = pickShotFrames(sh, S.cfg.vision.shotFrames);
        // 2026-12-22 提速（B1）：长镜头（超过 longShotSec）在镜头内均匀补抽若干帧（上限 longShotExtraFrames），
        // 只送首/中/尾三帧容易漏中间内容；短镜头、或用户显式 SHOT_VISION_FRAMES=1/2 时行为不变。补帧标签「补帧(extraN)」。
        const autoFrames = !['1', '2'].includes(String(S.cfg.vision.shotFrames || 'auto'));
        const extras = autoFrames ? planShotExtraFrames(sh, framesSent, { longShotSec: S.cfg.vision?.longShotSec ?? 4, maxExtra: S.cfg.vision?.longShotExtraFrames ?? 2 }) : [];
        const vision = await ctx.step(`vision:${sh.index}`, async () => {
          const dir = S.tmpDir('kf');
          try {
            // 长镜头的补帧从原视频抽（每帧唯一文件名 extra_${j}.jpg，并行安全）
            if (extras.length) {
              const src = await shared.get(manifest.sourceKey);
              await Promise.all(extras.map(async (x, j) => { x.file = await extractFrame(src, x.t, join(dir, `extra_${j + 1}.jpg`)); }));
            }
            const fracOf = (k) => k === 'first' ? 0 : k === 'mid' ? 0.5 : k === 'last' ? 1 : ((extras.find((x) => x.key === k)?.t ?? sh.start) - sh.start) / Math.max(0.001, sh.end - sh.start);
            const entries = [
              ...framesSent.map((k) => ({ k, at: fracOf(k), load: () => frameUrl(S, frameCache, sh.keyframes[k], dir) })),
              ...extras.map((x) => ({ k: x.key, at: fracOf(x.key), load: async () => toDataUrl(x.file) })),
            ].sort((a, b) => a.at - b.at || (FRAME_LABEL[a.k] ? 0 : 1) - (FRAME_LABEL[b.k] ? 0 : 1));
            const sentKeys = entries.map((e) => e.k);
            const framesLoaded = await Promise.all(entries.map(async (e) => ({ url: await e.load(), label: frameLabel(e.k) })));
            const speech = speechIn(sh, sentences);
            gate.check();
            const out = await S.llm(ctx, 'shotVision', { shot: sh, speech, productHint: p.product?.name || p.brief || '', frameLabels: framesLoaded.map((x) => x.label) }, { vision: true, images: framesLoaded, meta: { hasFace: sh.index % 2 === 0, hasProduct: true, framesSent: sentKeys } });
            // 模型若把文字标到补帧上，按时间就近归到 first/mid/last，保持 texts[].frames 契约
            const clean = normalizeTextFrames(out, extras, sh);
            return { ...clean, framesSent: sentKeys };
          } catch (e) {
            if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e;
            ctx.warn(`镜头 ${sh.index + 1} 没看清，先按默认处理：${e.message}`); return { shotType: '未知', faceVisible: true, productVisible: true, action: '', error: e.message, framesSent }; }
          finally { S.rmTmp(dir); }
        });
        return { ...sh, speech: speechIn(sh, sentences), vision };
      });
      ctx.log(`看完了 ${shots.length} 个镜头`);

      // 3.2 标题/花字的实际出现时间（2026-12-17）：三帧推算的时间在长镜头里会长出好几十秒，这里用代码量一遍（不花钱）
      // 3.5 全片风格锚（P7）：均匀抽几帧看整体气质、剪辑节奏和文字排版习惯，给全片一套统一的样式
      // 3.6 看穿搭（2026-12-17）：变装视频原片有好几套衣服，要先分清「每套出现在哪」，后面才能让客户逐套指定穿哪件。
      //     先用免费规则判断像不像换装，像才花一次看图的钱；出错只记一句，不挡看原视频。
      // 2026-12-21：风格锚和穿搭互不依赖，一起发出去等。
      // 2026-12-22：文字出现时间（本地 ffmpeg 量，不花钱）也只依赖看过的镜头，原来在风格锚 / 穿搭之前串行等完，
      //            现在三步一起发出去，省掉一整段等待。
      ctx.progress(0.86, '正在看原视频');
      // 2026-12-23：先用专用 OCR 把标题 / 花字的框校准，再量出现时间；去字、加新标题都用这个框
      const boxesP = ctx.step('textBoxes', async () => (await planJob.catch(() => false) || S.project(p.id).settings?.textMode === 'plan' ? {} : calibrateTextBoxes(S, ctx, { sourceKey: manifest.sourceKey, shots, srcFile: await shared.getOrNull(manifest.sourceKey), gate }))).then((bx) => {
        for (const [id, b] of Object.entries(bx || {})) {
          const [si, k] = id.slice(1).split('_').map(Number);
          const vt = shots.find((x) => x.index === si)?.vision?.texts?.[k];
          if (!vt) continue;
          if (!b) { vt.boxUnsure = true; continue; }
          vt.box = b.box;
          if (b.lines) vt.lines = b.lines;
          if (b.span) { vt.span = b.span; vt.spanByOcr = true; }
        }
      });
      boxesP.catch(() => {}); // 错误在下面 await 时抛
      const spansP = ctx.step('textTiming', async () => boxesP.then(async () => measureTextSpans(S, ctx, { sourceKey: manifest.sourceKey, shots, srcFile: await shared.getOrNull(manifest.sourceKey), gate })));
      // 2026-12-22 审查修正：style 的提示词要用「量出来的文字出现时间」，所以先等 span 写回 shots 再让 style 取 collectTexts；
      // 用 spansApplied 当闸门，style 的图片下载仍与 textTiming / looks 并行，只是 LLM 调用前等一下。
      const spansApplied = spansP.then(async (sp) => {
        await boxesP; // 重试时 textTiming 命中缓存，也要等校准的框写回
        for (const [id, sp1] of Object.entries(sp || {})) {
          const [si, k] = id.slice(1).split('_').map(Number);
          const vt = shots.find((x) => x.index === si)?.vision?.texts?.[k];
          if (vt && !vt.spanByOcr) vt.span = sp1;
        }
        return sp;
      });
      const styleData = onceStep(ctx, 'style', async () => {
        const allShots = manifest.shots || [];
        // 2026-12-22 提速（B2）：风格锚只要有图就行——优先选逐镜头看图时已经放进复用缓存的帧（省一次下载 / 缩放），
        // 缓存里没有（比如镜头步骤是上次断点直接返回的）再按原来的 mid → first 取。
        const pickKey = (sh) => {
          const kf = sh?.keyframes || {};
          for (const k of ['mid', 'first', 'last']) if (kf[k] && frameCache.has(kf[k])) return kf[k];
          return kf.mid || kf.first;
        };
        const frames = allShots.map((sh) => ({ shot: sh, key: pickKey(sh) })).filter((x) => x.key);
        // 风格锚看的是全片共同特征（色调/气质/排版习惯），不是逐帧内容：很短的片子（≤6 秒）统一抽 3 帧就够；
        // 更长的保持 cfg.vision.styleFrames 可配（默认 6，夹 3~10）。
        const want = Math.max(3, Math.min(10, S.cfg.vision.styleFrames || 6));
        const effWant = meta.duration <= 6 ? Math.min(want, 3) : want;
        const n = Math.min(effWant, frames.length);
        const picked = [];
        for (let i = 0; i < n; i++) picked.push(frames[n === 1 ? 0 : Math.round((i * (frames.length - 1)) / (n - 1))]);
        const uniq = picked.filter((x, i) => picked.findIndex((y) => y.key === x.key) === i);
        if (!uniq.length) return null;
        const dir = S.tmpDir('style');
        try {
          // allSettled：任一张图失败也要等其余下载/缩放结束，否则 finally 里的 rmTmp 会和其他在写的进程抢目录
          const settled = await Promise.allSettled(uniq.map(async (x) => ({ url: await frameUrl(S, frameCache, x.key, dir), label: `${x.shot.start.toFixed(1)}s` })));
          const bad = settled.find((r) => r.status === 'rejected');
          if (bad) throw bad.reason;
          const images = settled.map((r) => r.value);
          await spansApplied; // 等文字出现时间写回（出错也只是退回按帧推算，不挡风格锚）
          ctx.checkCancel?.();
          const avgShotSec = allShots.reduce((s, x) => s + x.duration, 0) / Math.max(1, allShots.length);
          return await S.llm(ctx, 'styleAnchor', { shotCount: allShots.length, avgShotSec, durationSec: meta.duration, texts: collectTexts(shots), frameTimes: uniq.map((x) => x.shot.start) }, { vision: true, images, label: '看原视频' });
        } catch (e) {
          if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e;
          ctx.warn(`整体气质没看出来，先用统一的默认样式：${e.message}`);
          return null;
        } finally { S.rmTmp(dir); }
      });
      // 视频类型（D100）在看穿搭之前收：用户没选的用系统识别的（变装以外的类型跳过看穿搭）
      const looks0 = looksEarly.then((r) => r ?? onceStep(ctx, 'looks', async () => detectLooks(S, ctx, { item, manifestItem: manifest.item, shots, industry: p.industry, sourceKey: manifest.sourceKey, duration: meta.duration, prefix, srcFile: await shared.getOrNull(manifest.sourceKey), videoType: (await vtypeJob)?.key || '' })));
      // 2026-12-25（D103）：后面的拆解、切段只等「换了几套」；文字时间和风格锚只有拼分镜才用得到，留在后台接着跑，拼之前再收
      spansApplied.catch(() => {}); styleData.catch(() => {}); shared.hold(spansApplied);
      const looksRes = await looks0;
      // 2026-12-23：定了卡点变装却没认出换装 → 停下来说清楚，不悄悄按一套衣服做完再扣做视频的钱
      if (S.cfg.vision.looks && !looksRes?.detected && !timeline0(S, p) && (await vtypeJob)?.key === 'outfit') {
        ctx.warn(`选的是卡点变装，但没认出换装：${looksRes?.reason || ''}`);
        throw new NonRetryableError(ERR.BAD_INPUT, '这条选的是卡点变装，但没认出原视频换了几套衣服，先停在这里，还没开始做视频。可以换一条原视频，或者新建作品时把类型改成「商品换物」');
      }
      // 换装点对齐到原片真实的转场帧（不花钱，ffmpeg 量帧差）：整条生成时模型照提示词里的时间换装，时间要准到帧
      let looks = await ctx.step('looks_snap', async () => snapLooks(S, ctx, looksRes, manifest.sourceKey, await shared.getOrNull(manifest.sourceKey)));
      // 开头那套是「变装前」：先穿和原片一样的衣服，第一次转场才换成客户选的（D104）
      looks = markBefore(looks, { outfit: (await vtypeJob)?.key === 'outfit' });
      // 卡点变装（换得多、每套很短）：整条一次交给视频模型生成，不切段（2026-12-18 D94）
      // 衣服不够：只做前面够的那几套，后面的原片不用（2026-12-25 用户定，D102）。件数记进检查点，中途重试时截点不变
      const { have } = await ctx.step('looks_have', async () => ({ have: S.mentionedProducts(S.project(p.id)).length }));
      const allLooks = looks;
      let outfitTrim = timeline0(S, p) ? null : trimLooks(allLooks, have);
      const outfitWhole = !timeline0(S, p) && isBeatOutfit(allLooks, outfitTrim?.cutAt ?? meta.duration, { enabled: S.cfg.video?.outfitWhole !== false });
      if (outfitWhole) outfitTrim = trimLooks(allLooks, have, { maxItems: MAX_LOOK_IMAGES }); // 整条生成一次最多收 10 张定妆照
      if (outfitTrim) {
        looks = outfitTrim.looks; useLen = outfitTrim.cutAt;
        ctx.log(`原片换了 ${outfitTrim.from} 套，你选了 ${have} 件（一条最多 ${MAX_LOOK_IMAGES} 套）：只做前 ${outfitTrim.to} 套${looks.items[0].role === '变装前' ? '（开头那套和原片穿得一样）' : ''}，用原片前 ${useLen.toFixed(2)} 秒，后面的不做`);
      }
      if (!outfitWhole && timeline0(S, p) && looks?.detected) { ctx.log('用你自己的口播稿：按口播做，不按换装分段'); looks = { ...looks, detected: false }; }
      if (outfitWhole) ctx.log(`卡点变装：${looks.items.length} 套、每套很短，整条一次生成（先出造型方案和定妆照，出好直接接着做）`);
      if (looks.detected) ctx.log(`这是${looks.kind}视频：原片换了 ${looks.items.length} 套衣服（${looks.items.map((x) => `第${x.id}套 ${x.desc}${x.role === '变装前' ? '·变装前' : ''}`).join('；')}），换装点 ${looks.changes.map((c) => `${c.at.toFixed(1)}s${c.approx ? '(约)' : ''}`).join('、')}`);
      else if (!looks.skipped) ctx.log(`穿搭：${looks.reason}`);

      // 4. LLM 汇总（钩子、节奏、结构）
      ctx.progress(0.9, '正在整理原视频的钩子、节奏、结构');
      // 整条一次生成的卡点变装不按内容分段：拆解和切片段同时做，拼分镜前再收（D103）
      const analysisJob = onceStep(ctx, 'analysis', () => S.llm(ctx, 'analysis', { goal: p.goal, item: { ...item, ...(manifest.item || {}) }, shots, transcript: sentences, durationSec: meta.duration, speechDet, looks: looks.detected ? looks : null }, { model: S.cfg.llm.models.analysis }));
      analysisJob.catch(() => {});
      let analysis = outfitWhole ? null : await analysisJob;

      // 4.4.1 商品换物整条一次生成（D100）：选了 / 认成商品换物、原片没人对着镜头说话、也不是用自己的口播稿 → 不分段
      //       （有人对着镜头说话的照口播分段：一次生成超过 15~20 秒口播会乱）
      const vt = await vtypeJob;
      const speechNow = speechResult(analysis, vt);
      const speaker = await speakerJob;
      if (vt?.key === 'voice' || speaker?.talking === false) ctx.log('人物没有开口，声音是画外旁白：新片里人物也不开口');
      const talkingNow = !!timeline || talkingHead({ narration: { present: speechNow.present }, shots });
      const productWhole = vt?.key === 'product' && !outfitWhole && !timeline && !talkingNow && S.cfg.video?.productWhole !== false;
      if (productWhole) ctx.log(`商品换物：整条一次生成（${meta.duration.toFixed(1)} 秒），不按内容分段`);
      else if (vt?.key === 'product' && talkingNow && !outfitWhole) ctx.log('选的是商品换物，但原片有人出镜、也有人声：按口播分段做');

      // 4.5 按 AI 认定的段落边界切生成段（这是分段真正该发生的地方）
      // 旧顺序是「先按 5 秒机械切段 → 再让 AI 看」，单镜头视频会被均分成一堆一模一样的小段，
      // 每段拿到的画面和编辑指令都重复。正确顺序是「AI 先看懂全文 → 由内容决定边界 → 再切物理片段」。
      const segments = await ctx.step('semantic', async () => {
        const inRange = (x) => x.start < useLen - 0.05;
        const clip = (x) => ({ ...x, end: Math.min(x.end, useLen), duration: Math.min(x.end, useLen) - x.start });
        const shotsUse = useLen < meta.duration ? manifest.shots.filter(inRange).map(clip) : manifest.shots;
        const parts = normalizeStructure(analysis?.structure, meta.duration).filter(inRange).map(clip);
        const sentUse = sentences.filter((x) => x.end <= useLen + 0.05);
        const hardCuts = looks.detected ? looks.changes.map((c) => c.at).filter((t) => t < useLen) : [];
        let plan = outfitWhole
          ? [{ start: 0, end: useLen, duration: useLen, shotIndexes: shotsUse.map((x) => x.index), part: '卡点变装（整条一次生成）' }]
          : productWhole ? planProductChunks(shotsUse, useLen, { maxSec: S.cfg.video?.productWholeMaxSec ?? 45, minSec: S.cfg.video?.minGenSec ?? 2 })
          : planSemanticSegments(shotsUse, { parts, sentences: sentUse, total: useLen, max: SEMANTIC_MAX_SEC, min: SEMANTIC_MIN_SEC, hardCuts });
        // 口播作品（D95）：分段边界吸附到句子之间的停顿，不在一句话中间切（参考视频里不能带着下一句的开头）
        const speech0 = speechNow;
        if (!outfitWhole && !productWhole && speech0.present && sentUse.length > 1 && plan.length > 1) {
          const before = plan.map((x) => `${x.start.toFixed(1)}-${x.end.toFixed(1)}`).join(' ');
          plan = snapSegmentsToSentences(plan, sentUse, { minSec: S.cfg.video?.minGenSec ?? 2, total: useLen, hardCuts });
          const after = plan.map((x) => `${x.start.toFixed(1)}-${x.end.toFixed(1)}`).join(' ');
          if (after !== before) ctx.log(`口播：分段边界挪到句子说完的地方（${before} → ${after}）`);
        }
        // 用自己口播稿的作品：相邻段合并成大段（每段一次生成，接缝越少越顺；D97）
        // 2026-12-25（D107）：AI 改写的口播 / 画外旁白也一样（原来只有用自己稿子的才合并，16 秒的旁白被切在一个镜头中间，两截各生成各的，背景会跳）；
        // 整条比上限只多一点点（≤ 2 秒）的不为这一点拆成两段——20 秒以内一次生成都是稳的
        const chunkCfg = S.cfg.video?.speechChunkMaxSec ?? 20;
        const chunkMax = chunkCfg > 0 && useLen <= chunkCfg + 2 ? useLen : chunkCfg;
        // 画外旁白（D107）：声音由系统配，不用管句子停在哪，按镜头一段一段做
        const shotwise = !outfitWhole && !productWhole && talkingNow && S.cfg.video?.speechAi !== false && voiceoverOf({ speaker }, { ...(S.project(p.id).settings || {}), ...(vt?.key ? { videoType: vt.key } : {}) }, S.cfg);
        const chunky = !shotwise && !outfitWhole && !productWhole && (!!timeline || (talkingNow && S.cfg.video?.speechAi !== false));
        if (shotwise) {
          const parts0 = plan;
          plan = planShotChunks(shotsUse, useLen, { maxSec: chunkCfg || 15 }).map((x) => { const o = parts0.find((y) => (x.start + x.end) / 2 >= y.start && (x.start + x.end) / 2 < y.end); return { ...x, ...(o?.part ? { part: o.part } : {}), ...(o?.purpose ? { purpose: o.purpose } : {}) }; });
          const fades = shotsUse.filter((x) => x.fade).length;
          ctx.log(`画外旁白：按镜头分成 ${plan.length} 段，一段一个画面${fades ? `；${fades} 处叠化转场合成时照原片重做` : ''}；旁白用系统配音，背景音乐用原片的`);
        }
        if (chunky && plan.length > 1 && chunkMax > 0) {
          const n0 = plan.length;
          plan = mergeSpeechChunks(plan, { maxSec: chunkMax });
          if (plan.length < n0) ctx.log(`口播：${n0} 段合并成 ${plan.length} 大段（每段不超过 ${Math.ceil(chunkMax)} 秒，一段一次生成，接缝更少）`);
        }
        // 太长的段在句子之间拆开（一次生成超过 20 秒口播容易乱，D98）
        if (chunky && chunkMax > 0) {
          const n1 = plan.length;
          plan = splitLongChunks(plan, sentUse, { maxSec: chunkMax, minSec: SEMANTIC_MIN_SEC, shotCuts: shotsUse.slice(1).map((x) => x.start) });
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
          const src = await shared.get(manifest.sourceKey);
          // 2026-12-22 提速：切段（ffmpeg 重编码 + 上传）原来逐段串行，段多时线性变慢；改成限并发，结果仍按 plan 顺序。
          const cutLimit = Math.max(1, Math.min(4, S.cfg.segment?.cutConcurrency ?? 3));
          const cut = await mapLimit(plan, cutLimit, async (s, i) => {
            gate.check(); // 2026-12-22（取消）：已取消 / 主链路终态失败时不再起新的切段
            ctx.progress(0.9 + 0.08 * (i / plan.length), `按内容切第 ${i + 1}/${plan.length} 段`);
            // 短于生成下限的段（卡点变装每套约 0.5 秒）：以这一段为中心从原片多取一截当参考，生成后只留这一段自己的时间
            const win = s.refStart != null ? { start: s.refStart, end: s.refEnd } : refWindow(s, outfitTrim ? meta.duration : useLen, S.cfg.video?.minGenSec ?? 2);
            if (win) { s.refStart = win.start; s.refEnd = win.end; }
            // 2026-12-22（A7 更细断点）：原来全部段挤在 semantic 一个检查点里，中途取消 / 出错重试要重切所有段（重编码 + 重传）；
            // 现在每段一个检查点（key 带段序号、边界、参考窗，分段边界若变了不会误用旧片段），切好的直接复用，幂等、不重复花费。
            const segStep = `cut:${i}:${Number(s.start).toFixed(2)}-${Number(s.end).toFixed(2)}${win ? `:r${win.start.toFixed(2)}-${win.end.toFixed(2)}` : ''}`;
            const clipKey = await ctx.step(segStep, async () => {
              const file = join(dir, `sem_${String(i).padStart(2, '0')}.mp4`);
              try {
                await cutSegment(src, win ? win.start : s.start, win ? win.end : s.end, file);
                const k = `${prefix}/segments/sem_${String(i).padStart(2, '0')}.mp4`;
                await S.putFile(k, file);
                return k;
              } catch (e) {
                if (e?.code === ERR.CANCELLED) throw e;
                // 切不出来就退回「覆盖这段时间的预制片段」里最长的一条，至少保证这段有画面可用
                const fallback = (manifest.segments || [])
                  .filter((m) => m.end > s.start && m.start < s.end)
                  .sort((a, b) => (Math.min(b.end, s.end) - Math.max(b.start, s.start)) - (Math.min(a.end, s.end) - Math.max(a.start, s.start)))[0];
                ctx.warn(`第 ${i + 1} 段切片失败：${e.message}`);
                return fallback?.clipKey || null;
              }
            });
            if (!clipKey) { ctx.warn(`第 ${i + 1} 段（${s.start.toFixed(1)}-${s.end.toFixed(1)}s）没切出可用画面，跳过这一段`); return null; }
            return { s, clipKey };
          });
          const out = [];
          for (const r of cut) {
            if (!r) continue;
            const { s, clipKey } = r;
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
      // 原片每条字幕 / 标题花字 / 产品标签 / 箭头 / 彩带的位置和时间在 2.6 已经起头在后台记了，这里收结果：
      // 生成前按它擦字，合成时按它加字。失败不挡流程（记不下就按大概位置擦）。
      let overlays = null;
      if (overlaysJob) {
        ctx.progress(0.985, '正在记下原片上每条字的位置');
        overlays = await overlaysJob;
      }
      // AI 改写的：人物出镜不到一半、或者最后判定没有口播 → 走配音 / 只配音乐，字还是按原来的做法叠
      // 语音听错的同音字，用画面上的字幕改过来（改写文案、查重都看这份原话）
      const { sentences: saidRight, fixed: saidFixed } = timeline ? { sentences, fixed: 0 } : fixByCaptions(sentences, overlays?.said || []);
      if (saidFixed) ctx.log(`语音听错的字按画面字幕改了 ${saidFixed} 句：${saidRight.filter((x) => x.asrText).map((x) => `${x.asrText} → ${x.text}`).join(' / ')}`);
      if (aiPlan && S.project(p.id).settings?.textMode === 'plan' && !(await planJob.catch(() => false) && talkingHead({ narration: { present: speechResult(analysis, vt).present }, shots }))) { S.patchSettings(p.id, { textMode: '' }); overlays = null; }

      // 5. 分镜（segments 已由上面的语义分段得到）
      // hasNarration=false 时下游（写文案 / 配音）一律不生成口播：客户选的是只有背景音乐的视频，就不能硬塞配音
      // 客户给了自己的口播稿：不管原片有没有人说话，都按「有口播」做（稿子要念出来）
      // 分轨（2.5 起的那笔）到这里才收：它只影响成片用哪段伴奏，前面所有看图 / 分段都不用等它。
      const bgmStep = await bgmJob;
      if (outfitWhole) analysis = await analysisJob;
      const [styleRes] = await Promise.all([styleData, spansApplied]);
      // 兼容旧版（这里以前存的是 key 字符串；排队中的老任务恢复时可能是字符串）
      const bgm = typeof bgmStep === 'string' ? { key: bgmStep } : (bgmStep || { key: null });
      const bgmKey = bgm.key || null;
      const speech = speechResult(analysis, vt);
      if (!speech.present && sentences.length) ctx.log(`按「没有口播」处理（${speech.reason}）：不写口播文案、不配音，成片只配背景音乐`);
      // 留给「再做一条」：这次按什么规则、什么类型看的，用到第几秒
      await ctx.step('read_meta', async () => ({ v: READ_VERSION, type: (await vtypeJob)?.key || '', useLen }));
      const storyboard = {
        source: { itemId: item.id, durationSec: meta.duration, width: meta.width, height: meta.height, fps: meta.fps, hasAudio: meta.hasAudio, storageKey: manifest.sourceKey, coverKey: manifest.coverKey, bgmKey, bgmFallback: bgm.fallback || '', bgmCheckKey: bgm.checkKey || null },
        // 截短的作品：截点之后原片的字不要
        texts: collectTexts(shots).filter((t) => t.start < useLen).map((t) => ({ ...t, end: Math.min(t.end, useLen) })),
        transcript: { provider: S.providers.asr.name, sentences: outfitTrim ? sentences.filter((x) => x.end <= useLen + 0.05) : saidRight },
        // 有没有人说话：写文案 / 配音 / 字幕都以它为准（hasAudio 只代表有音轨，不能拿来判断口播）
        narration: { present: speech.present, reason: speech.reason, by: speech.by, coverage: speech.coverage ?? null, sentences: speech.sentences ?? sentences.length, charsPerSec: speech.charsPerSec ?? null, ...(voiceKind?.gender ? { gender: voiceKind.gender } : {}) },
        shots, analysis, segments, looks,
        ...(outfitWhole ? { outfitWhole: true } : {}),
        ...(outfitTrim ? { outfitTrim: { from: outfitTrim.from, to: outfitTrim.to, cutAt: useLen, ...(have > looks.items.filter((x) => x.role !== '变装前').length ? { capped: true } : {}) } } : {}),
        ...(productWhole ? { productWhole: true } : {}),
        ...(timeline ? { timeline } : {}),
        ...(overlays ? { overlays } : {}),
        ...(speaker ? { speaker } : {}),
        // 全片统一的风格锚：画质/剪辑气质/文字样式；旧的 4 个词（色调/光线/构图/氛围）作兜底
        styleAnchor: normalizeStyleAnchor(styleRes, analysis?.styleAnchor),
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
      // 参考视频擦字一段要两三分钟：现在就在后台先擦，写文案、配音的时候同时进行（D107）
      try { (await import('./render.js')).prefetchClean(S, p.id); } catch (e) { ctx.log(`提前擦字没起头，做到那一段时再擦：${e.message}`); }
      return { shots: shots.length, segments: segments.length };
}


/**
 * 标题 / 花字的位置和出现时间用专用 OCR 校准（2026-12-23）：{ 文字 id: { box, span? } | null }。
 * null = 那一帧里读不到这句字（框不可信，不拿它去字）；OCR 没读成的不返回，照旧用原来的框。
 * 镜头里再隔一段读一次：标题会放大 / 移动，框取并集；出现到哪一秒也按读到的算（人在字后面动，比像素量不准）。
 */
export async function calibrateTextBoxes(S, ctx, { sourceKey, shots, srcFile = null, gate = null }) {
  const list = textsToMeasure(shots, { minSec: 0 });
  if (!list.length || !(sourceKey || srcFile) || S.cfg.providerMode === 'mock') return {};
  const dir = S.tmpDir('txtbox');
  try {
    const src = srcFile || await S.localCopy(sourceKey, dir);
    const cache = new Map(); let left = 72; // 每次一张图；上限防止镜头很多的长片一直读
    const readAt = (t) => {
      const key = t.toFixed(2);
      if (!cache.has(key)) {
        if (left-- <= 0) return Promise.resolve(null);
        cache.set(key, (async () => {
          for (let k = 0; k < 3; k++) {
            gate?.check?.();
            try {
              const f = await extractFrame(src, t, join(dir, `t${key}.jpg`), { width: 720 });
              const lines = parseOcr(await S.llm(ctx, 'overlayOcr', {}, { vision: true, json: false, model: S.cfg.vision?.ocrModel, images: [{ url: await toDataUrl(f, { maxEdge: 1280 }) }], label: '看原视频' }));
              if (lines) return lines;
            } catch (e) { if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP || e?.code === ERR.CANCELLED) throw e; }
          }
          return null;
        })());
      }
      return cache.get(key);
    };
    const out = await calibrateTexts(list, readAt, (items, fn) => mapLimit(items, 4, fn));
    const n = Object.values(out).filter(Boolean).length;
    ctx.log(`标题 / 花字的位置校准了 ${n} 处${Object.keys(out).length > n ? `，${Object.keys(out).length - n} 处没读到（不拿它去字）` : ''}`);
    return out;
  } finally { S.rmTmp(dir); }
}

/** 量标题/花字的实际出现时间：返回 { 文字id: [开始秒, 结束秒] }；量不了的不返回（退回三帧推算） */
async function measureTextSpans(S, ctx, { sourceKey, shots, srcFile = null, gate = null }) {
  const list = textsToMeasure(shots);
  if (!list.length || !(sourceKey || srcFile)) return {};
  const dir = S.tmpDir('txtspan');
  const out = {};
  try {
    const src = srcFile || await S.localCopy(sourceKey, dir);
    // 2026-12-22（A3）：同镜头多条文字合批一次解码（sampleTextRegions）；失败自动退回逐条
    const samples = await sampleTextRegions(src, list, dir, gate);
    const got = await mapLimit(list, 3, async (t) => {
      try {
        gate?.check?.();
        const hit = samples.get(t.id);
        if (hit?.err) throw hit.err;
        // 整个镜头范围里量（最长 5 分钟），框四周各放大一点，容忍 AI 给的框不太准
        const smp = hit?.smp || await regionSamples(src, textRegionOpt(t, dir));
        const run = textRunAround(smp, t.refT);
        if (!run) return null;
        const sp = [Math.max(t.shotStart, run[0]), Math.min(t.shotEnd, run[1])];
        if (sp[1] - sp[0] < 0.3) return null;
        if (Math.abs(sp[0] - t.start) > 0.5 || Math.abs(sp[1] - t.end) > 0.5) ctx.log(`文字「${String(t.text || t.id).slice(0, 16)}」实际出现在 ${sp[0].toFixed(1)}~${sp[1].toFixed(1)} 秒（按抽帧推算是 ${t.start.toFixed(1)}~${t.end.toFixed(1)} 秒）`);
        return [t.id, sp];
      } catch (e) {
        if (e?.code === ERR.CANCELLED) throw e;
        ctx.warn(`文字 ${t.id} 的出现时间没量出来，按抽帧推算：${e.message}`); return null;
      }
    });
    for (const it of got) if (it) out[it[0]] = it[1];
  } catch (e) {
    if (e?.code === ERR.CANCELLED) throw e;
    ctx.warn(`文字出现时间没量出来，按抽帧推算：${e.message}`);
  }
  finally { S.rmTmp(dir); }
  return out;
}

/** 一条文字区域采样的参数（原来内联在 measureTextSpans 里；2026-12-22 抽出来给合批 / 逐条兜底共用） */
function textRegionOpt(t, dir, name = t.id) {
  const end = Math.min(t.shotEnd, t.shotStart + 300);
  const box = { x: t.box.x - 0.02, y: t.box.y - 0.01, w: t.box.w + 0.04, h: t.box.h + 0.02 };
  return { start: t.shotStart, end, box, step: 0.5, out: join(dir, `${name}.raw`) };
}

/**
 * 按「同一时间窗（同一镜头）+ 同一个框」合并要采样的文字区域（2026-12-22，A3）。
 * 同一镜头里的多条文字时间窗完全一样，可以一次解码；框一样的（AI 把一行字拆成几处）直接共用一份采样。
 */
export function groupTextRegions(list, dir = '.') {
  const byShot = new Map();
  for (const t of list) {
    const o = textRegionOpt(t, dir);
    const sk = `${o.start}|${o.end}`;
    if (!byShot.has(sk)) byShot.set(sk, { start: o.start, end: o.end, step: o.step, regions: [], n: 0 });
    const g = byShot.get(sk);
    const boxKey = [o.box.x, o.box.y, o.box.w, o.box.h].map((v) => Number(v).toFixed(4)).join(',');
    let r = g.regions.find((x) => x.boxKey === boxKey);
    if (!r) { r = { boxKey, box: o.box, out: join(dir, `g${byShot.size}_r${g.n++}.raw`), ids: [] }; g.regions.push(r); }
    r.ids.push(t.id);
  }
  return [...byShot.values()];
}

/**
 * 一次解码量多条文字区域（2026-12-22，A3）：一条 ffmpeg 一次解码 + split 出 N 路 crop（和 regionSamples 同样从 start 起每 step 秒一帧），
 * 同一镜头 N 条文字从 N 个进程降到 1 个。纯参数构造，好测。
 */
export function batchRegionSampleArgs(src, regions, { start = 0, end, step = 0.5, w = 48, h = 16 } = {}) {
  const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
  const cropOf = (box) => {
    const bx = { x: clamp01(box.x), y: clamp01(box.y), w: Math.max(0.02, Math.min(1 - clamp01(box.x), clamp01(box.w))), h: Math.max(0.02, Math.min(1 - clamp01(box.y), clamp01(box.h))) };
    return `crop=trunc(iw*${bx.w.toFixed(4)}/2)*2:trunc(ih*${bx.h.toFixed(4)}/2)*2:trunc(iw*${bx.x.toFixed(4)}):trunc(ih*${bx.y.toFixed(4)})`;
  };
  const n = regions.length;
  const parts = [`[0:v]fps=${(1 / step).toFixed(4)},split=${n}${regions.map((_, i) => `[s${i}]`).join('')}`];
  regions.forEach((r, i) => parts.push(`[s${i}]${cropOf(r.box)},scale=${w}:${h}:flags=area,format=gray[o${i}]`));
  const args = ['-ss', Math.max(0, start).toFixed(3), '-t', Math.max(step, end - start).toFixed(3), '-i', src, '-an', '-filter_complex', parts.join(';')];
  regions.forEach((r, i) => args.push('-map', `[o${i}]`, '-f', 'rawvideo', r.out));
  return args;
}

/** 合批采样执行：返回 Map(region.id -> { start, step, w, h, frames })；失败抛错由调用方逐条兜底 */
export async function batchRegionSamples(src, regions, { start = 0, end, step = 0.5, w = 48, h = 16 } = {}) {
  await ffmpeg(batchRegionSampleArgs(src, regions, { start, end, step, w, h }), { timeoutMs: 10 * 60e3 });
  const out = new Map();
  for (const r of regions) {
    const buf = readFileSync(r.out);
    const n = Math.floor(buf.length / (w * h));
    out.set(r.id, { start, step, w, h, frames: Array.from({ length: n }, (_, i) => buf.subarray(i * w * h, (i + 1) * w * h)) });
  }
  return out;
}

/**
 * 文字区域采样（2026-12-22，A3）：按镜头分组，同镜头多条文字合成一次 ffmpeg（batchRegionSamples），
 * 只有一条就直接 regionSamples；合批失败（或其中任何一步出错）退回逐条 regionSamples —— 和原来完全一样的容错语义。
 * 采样本身仍限并发 3 个进程，结果按文字 id 放进 Map（单条失败记 { err }，由逐条循环照旧告警跳过）。
 */
async function sampleTextRegions(src, list, dir, gate = null) {
  const samples = new Map();
  const groups = groupTextRegions(list, dir);
  const optsOf = (g, r) => ({ start: g.start, end: g.end, box: r.box, step: g.step, out: r.out });
  await mapLimit(groups, 3, async (g) => {
    gate?.check?.();
    try {
      if (g.regions.length === 1) {
        const r = g.regions[0];
        const smp = await regionSamples(src, optsOf(g, r));
        for (const id of r.ids) samples.set(id, { smp });
        return;
      }
      const got = await batchRegionSamples(src, g.regions.map((r) => ({ ...optsOf(g, r), id: r.boxKey })), { start: g.start, end: g.end, step: g.step });
      for (const r of g.regions) for (const id of r.ids) samples.set(id, { smp: got.get(r.boxKey) });
    } catch (e) {
      if (e?.code === ERR.CANCELLED) throw e;
      for (const r of g.regions) {
        try { const smp = await regionSamples(src, optsOf(g, r)); for (const id of r.ids) samples.set(id, { smp }); }
        catch (e2) { for (const id of r.ids) samples.set(id, { err: e2 }); }
      }
    }
  });
  return samples;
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
