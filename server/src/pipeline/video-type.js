// 视频类型自动识别（2026-12-23 用户定，D100）
//   选好对标进确认页、原视频存好后，系统先认出这条是哪一类，确认页自动选好（用户可以改）：
//     outfit 卡点变装 / talk 出镜口播 / voice 画外旁白（2026-12-25，D107：人出镜但不开口，声音是旁白）/ product 商品换物
//   用户定的口径：画面里有人对着镜头说话的，就是出镜口播。
//   费用平台承担（确认页这一步不扣积分）：转一次文字 + 看一次 6 张图，约 1~2 分钱。
//   没等识别完就开工的（或直接调接口开工的），看原视频时复用已经转好的文字当场补识别一次。
import { join } from 'node:path';
import { j, now } from '../db/index.js';
import { ERR, outfitHint } from '@lj/shared';
import { probe, extractFrame, ffmpeg } from '@lj/media';
import { patchBenchmarkItem } from './fetch-source.js';

export const VIDEO_TYPE_LABELS = { outfit: '卡点变装', talk: '出镜口播', voice: '画外旁白', product: '商品换物' };
const KEYS = Object.keys(VIDEO_TYPE_LABELS);
const FRAMES = 6;

/**
 * 看图结果 + 转文字判断 + 标题提示 → 三选一（纯函数）。
 * @param {{ model?: {type?:string, faceOnCamera?:boolean, talkingToCamera?:boolean, outfitCount?:number, reason?:string}|null,
 *           speech?: {present:boolean}, hint?: {likely:boolean}, speaker?: {talking:boolean|null}|null }} x
 *   speaker：专门看嘴的结果（detectSpeaker）；有明确结论时，以它判断人有没有在开口
 * @returns {{ key: 'outfit'|'talk'|'voice'|'product', reason: string, by: 'model'|'rule' }}
 */
export function decideVideoType({ model = null, speech = { present: false }, hint = { likely: false }, speaker = null } = {}) {
  const m = model && typeof model === 'object' ? model : null;
  const said = !!speech?.present;
  if (!m) {
    // 看图没成：只按免费规则判
    if (hint?.likely) return { key: 'outfit', reason: '标题里有换装的词', by: 'rule' };
    if (said) return { key: 'talk', reason: '识别到有人在说话', by: 'rule' };
    return { key: 'product', reason: '没人说话，按展示产品处理', by: 'rule' };
  }
  const mt = KEYS.includes(m.type) ? m.type : '';
  const own = String(m.reason || '').trim().slice(0, 40);
  const n = Number(m.outfitCount) || 0;
  const seen = typeof speaker?.talking === 'boolean' ? speaker.talking : null;
  // 有人对着镜头说话就是口播（转写像在说话，画面里人在开口；模型判 talk 且没说人不出镜也算）
  const talking = seen ?? (m.talkingToCamera === true || (mt === 'talk' && m.faceOnCamera !== false));
  if (said && talking) return { key: 'talk', reason: (mt === 'talk' && own) || '画面里有人对着镜头讲解', by: 'model' };
  if (mt === 'outfit' || n >= 2) return { key: 'outfit', reason: (mt === 'outfit' && own) || `画面里换了 ${Math.max(2, n)} 套衣服`, by: 'model' };
  // 有人说话、人也出镜，但嘴没动：声音是画外旁白
  if (said && (m.faceOnCamera === true || seen === false)) return { key: 'voice', reason: (mt === 'voice' && own) || '人物出镜但没开口，声音是旁白', by: 'model' };
  return { key: 'product', reason: (mt === 'product' && own) || (said ? '人没有对着镜头说话，以展示产品为主' : '没人说话，以展示产品为主'), by: 'model' };
}

/**
 * 看嘴（D107）：声音里有人说话时，画面里的人是不是在开口。在说话的句子中间各取一小截（约 0.45 秒 4 帧拼成一张），看嘴型有没有变化。
 * 单张画面看不出来（闭眼合十、抿嘴微笑、侧脸都可能被当成「在说话」）。
 * 返回 { talking: true|false|null（看不清）, samples: [{ t, talking: true|false|null }] }
 */
export function speakerTimes(sentences, durationSec, { max = 10 } = {}) {
  const dur = Number(durationSec) || 0;
  let list = [];
  for (const s of sentences || []) {
    const a = Number(s.start), b = Math.min(Number(s.end), dur || Infinity);
    if (!(b - a > 0.6)) continue;
    // 长句子每 4 秒看一处
    const n = Math.max(1, Math.round((b - a) / 4));
    for (let i = 0; i < n; i++) list.push(Math.round((a + ((b - a) * (i + 0.5)) / n) * 100) / 100);
  }
  list = list.filter((t) => t > 0.3 && (!dur || t < dur - 0.4));
  if (list.length > max) list = Array.from({ length: max }, (_, i) => list[Math.round((i * (list.length - 1)) / (max - 1))]);
  return [...new Set(list)];
}
/** 逐处结果 → 整条结论：看得清的里面三成以上在开口就算有人在说（中间穿插空镜很正常） */
export function speakerVerdict(samples = []) {
  const on = samples.filter((x) => x.talking === true).length, off = samples.filter((x) => x.talking === false).length;
  return on + off ? on / (on + off) >= 0.34 : null;
}
export async function detectSpeaker(S, ctx, { srcFile, sentences, durationSec, label = '识别视频类型', free = true }) {
  const times = speakerTimes(sentences, durationSec);
  if (!times.length || !srcFile) return { talking: null, samples: [] };
  const dir = S.tmpDir('mouth');
  try {
    const images = await Promise.all(times.map(async (t, i) => {
      const f = join(dir, `m${i}.jpg`);
      await ffmpeg(['-ss', Math.max(0, t - 0.22).toFixed(3), '-i', srcFile, '-an', '-t', '0.7', '-vf', "fps=20/3,scale=432:-2,tile=4x1", '-frames:v', '1', '-q:v', '3', f]);
      return { url: await S.dataUrlOfFile(f, { maxEdge: 1728 }), label: `第 ${i + 1} 组` };
    }));
    const r = await S.llm(ctx, 'speakerCheck', { times }, { vision: true, images, free, label });
    const by = new Map((Array.isArray(r?.groups) ? r.groups : []).map((x) => [Number(x?.n), x]));
    const samples = times.map((t, i) => { const x = by.get(i + 1); return { t, talking: !x || x.mouth === 'unclear' || x.mouth == null ? null : x.mouth === 'talking' }; });
    return { talking: speakerVerdict(samples), samples };
  } finally { S.rmTmp(dir); }
}
/** 这一段里的人在不在开口：on 在说 / off 不开口（画外旁白）。先看这一段自己的几处，看不清就按整条的结论；都没有当在说 */
export function speakerOf(sb, seg, { videoType = '' } = {}) {
  if (videoType === 'voice') return 'off';
  const sp = sb?.speaker;
  if (!sp) return 'on';
  const own = speakerVerdict((sp.samples || []).filter((x) => x.t >= Number(seg.start) - 0.05 && x.t <= Number(seg.end) + 0.05));
  return (own ?? sp.talking) === false ? 'off' : 'on';
}

/**
 * 整条都是画外旁白（D107）：人物从头到尾不开口 → 声音和画面分开做：旁白用系统配音（一字不差）+ 原片的背景音乐，
 * 画面按镜头一段一段生成。12-25 国风那条整条一次生成：近景没换成、旁白多念了「与慈悲」。
 * 客户自己把类型改成别的（出镜口播等）就听客户的。VIDEO_VOICEOVER_TTS=false 退回让视频模型自己念。
 */
export function voiceoverOf(sb, settings = {}, cfg = {}) {
  if (cfg?.video?.voiceoverTts === false) return false;
  if (settings?.videoType === 'voice') return true;
  if (settings?.videoType && settings.videoTypeBy && settings.videoTypeBy !== 'auto') return false;
  return sb?.speaker?.talking === false;
}

/** 听一遍声音：是在说话（念白、旁白也算）还是在唱歌（D107）；没启用 / 没成返回 null，照旧按转出来的文字判断 */
export async function judgeVoice(S, ctx, { srcFile, durationSec, label = '识别视频类型' }) {
  const vk = S.providers.voiceKind;
  if (!vk?.enabled || !srcFile) return null;
  const dir = S.tmpDir('voicekind');
  try {
    const f = join(dir, 'a.mp3');
    await ffmpeg(['-i', srcFile, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', '-t', String(Math.min(60, Number(durationSec) || 60)), f]);
    const r = await vk.judge({ file: f });
    S.recordCost(ctx, r.cost, { kind: 'asr', note: '听声音：说话还是唱歌', label, free: true });
    return { voice: r.voice, gender: r.gender || '', confidence: r.confidence, reason: r.reason };
  } catch (e) {
    if (e?.code === ERR.CANCELLED) throw e;
    ctx.warn?.(`没听出来是说话还是唱歌，按转出来的文字判断：${e.message}`);
    return null;
  } finally { S.rmTmp(dir); }
}

/**
 * 识别一条原视频的类型。sentences / durationSec / hasAudio 给了就直接用（看原视频时复用已经转好的文字），
 * 没给就自己探测时长、转一次文字。所有调用都记成本、不扣客户积分（free）。
 */
export async function detectVideoTypeCore(S, ctx, { item = {}, srcFile, key, sentences = null, durationSec = null, hasAudio = null }) {
  const { speechVerdict, applyVoiceKind } = await import('./analyze.js'); // 动态引入：analyze.js 也引用本文件，避免循环依赖
  let dur = Number(durationSec);
  let audio = hasAudio;
  if (!(dur > 0) || audio == null) { const m = await probe(srcFile); dur = m.duration; audio = m.hasAudio; }
  let sents = Array.isArray(sentences) ? sentences : null;
  if (!sents) {
    sents = [];
    if (audio) {
      const url = S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(key);
      const r = await S.providers.asr.transcribe({ url, durationSec: dur, meta: { durationSec: dur } });
      S.recordCost(ctx, r.cost, { kind: 'asr', note: '识别视频类型：转文字', label: '识别视频类型', free: true });
      sents = r.sentences || [];
    }
  }
  const voiceKind = sents.length && audio ? await judgeVoice(S, ctx, { srcFile, durationSec: dur }) : null;
  const speech = applyVoiceKind(speechVerdict(sents, dur, { hasAudio: audio }), voiceKind);
  let model = null;
  // 有人说话：同时专门看一眼嘴有没有动（分清「对着镜头说」和「画外旁白」），和看图一起发，不多等
  const speakerP = speech.present ? detectSpeaker(S, ctx, { srcFile, sentences: sents, durationSec: dur }).catch((e) => { if (e?.code === ERR.CANCELLED) throw e; ctx.warn?.(`没看出人物有没有开口：${e.message}`); return null; }) : Promise.resolve(null);
  speakerP.catch(() => {});
  const dir = S.tmpDir('vtype');
  try {
    const times = Array.from({ length: FRAMES }, (_, i) => Math.max(0.1, Math.min(Math.max(0.1, dur - 0.1), (dur * (i + 0.5)) / FRAMES)));
    const images = await Promise.all(times.map(async (t, i) => {
      const f = await extractFrame(srcFile, t, join(dir, `f${i}.jpg`), { width: 540 });
      return { url: await S.dataUrlOfFile(f, { maxEdge: 720 }), label: `${t.toFixed(1)}s` };
    }));
    model = await S.llm(ctx, 'videoTypeDetect', {
      title: item.title || item.desc || '', music: item.music?.title || '', durationSec: dur,
      speech: { present: speech.present, reason: speech.reason, text: sents.map((s) => s.text).join(' ') },
      labels: images.map((x) => x.label),
    }, { vision: true, images, free: true, label: '识别视频类型' });
  } catch (e) {
    if (e?.code === ERR.CANCELLED) throw e;
    ctx.warn?.(`看图识别视频类型没成，先按规则判：${e.message}`);
  } finally { S.rmTmp(dir); }
  const speaker = await speakerP;
  const r = decideVideoType({ model, speech, hint: outfitHint(item), speaker });
  return { ...r, ...(speaker ? { speaker } : {}), ...(voiceKind ? { voiceKind } : {}), label: VIDEO_TYPE_LABELS[r.key], at: now() };
}

/** 识别结果记在对标上（换一条再换回来不用重认） */
export function saveVideoTypeAuto(S, benchmarkId, r) {
  patchBenchmarkItem(S, benchmarkId, (cur) => ({ ...cur, videoTypeAuto: { key: r.key, reason: r.reason, by: r.by, ...(r.speaker ? { speaker: r.speaker } : {}), ...(r.voiceKind ? { voiceKind: r.voiceKind } : {}), at: r.at || now() } }));
}

/** 确认页的识别任务：原视频存好后排一次（同一条对标只认一次） */
export function detectVideoTypeHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const { projectId, benchmarkId } = ctx.payload;
      const bm = S.db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=?', benchmarkId, projectId);
      if (!bm) return { skipped: 'no-benchmark' };
      const item = j(bm.item, {});
      if (item.videoTypeAuto?.key) return { skipped: 'done', key: item.videoTypeAuto.key };
      const key = item.saved?.key || item.sourceKey;
      if (!key) return { skipped: 'no-source' };
      ctx.progress(0.1, '正在识别视频类型');
      const dir = S.tmpDir('vtsrc');
      try {
        const src = await S.localCopy(key, dir);
        const r = await detectVideoTypeCore(S, ctx, { item, srcFile: src, key });
        saveVideoTypeAuto(S, bm.id, r);
        ctx.log(`视频类型：${r.label}（${r.reason}）`);
        const p = S.project(projectId);
        S.emit(p.account_id, { type: 'project', projectId, fields: ['benchmarks'] });
        return { key: r.key, by: r.by };
      } finally { S.rmTmp(dir); }
    },
  };
}
