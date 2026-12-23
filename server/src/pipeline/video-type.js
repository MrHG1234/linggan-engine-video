// 视频类型自动识别（2026-12-23 用户定，D100）
//   选好对标进确认页、原视频存好后，系统先认出这条是哪一类，确认页自动选好（用户可以改）：
//     outfit 卡点变装 / talk 出镜口播 / product 商品换物
//   用户定的口径：画面里有人对着镜头说话的，就是出镜口播。
//   费用平台承担（确认页这一步不扣积分）：转一次文字 + 看一次 6 张图，约 1~2 分钱。
//   没等识别完就开工的（或直接调接口开工的），看原视频时复用已经转好的文字当场补识别一次。
import { join } from 'node:path';
import { j, now } from '../db/index.js';
import { ERR, outfitHint } from '@lj/shared';
import { probe, extractFrame } from '@lj/media';
import { patchBenchmarkItem } from './fetch-source.js';

export const VIDEO_TYPE_LABELS = { outfit: '卡点变装', talk: '出镜口播', product: '商品换物' };
const KEYS = Object.keys(VIDEO_TYPE_LABELS);
const FRAMES = 6;

/**
 * 看图结果 + 转文字判断 + 标题提示 → 三选一（纯函数）。
 * @param {{ model?: {type?:string, faceOnCamera?:boolean, talkingToCamera?:boolean, outfitCount?:number, reason?:string}|null,
 *           speech?: {present:boolean}, hint?: {likely:boolean} }} x
 * @returns {{ key: 'outfit'|'talk'|'product', reason: string, by: 'model'|'rule' }}
 */
export function decideVideoType({ model = null, speech = { present: false }, hint = { likely: false } } = {}) {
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
  // 有人对着镜头说话就是口播（转写像在说话，画面里人在开口；模型判 talk 且没说人不出镜也算）
  if (said && (m.talkingToCamera === true || (mt === 'talk' && m.faceOnCamera !== false))) {
    return { key: 'talk', reason: (mt === 'talk' && own) || '画面里有人对着镜头讲解', by: 'model' };
  }
  if (mt === 'outfit' || n >= 2) return { key: 'outfit', reason: (mt === 'outfit' && own) || `画面里换了 ${Math.max(2, n)} 套衣服`, by: 'model' };
  return { key: 'product', reason: (mt === 'product' && own) || (said ? '人没有对着镜头说话，以展示产品为主' : '没人说话，以展示产品为主'), by: 'model' };
}

/**
 * 识别一条原视频的类型。sentences / durationSec / hasAudio 给了就直接用（看原视频时复用已经转好的文字），
 * 没给就自己探测时长、转一次文字。所有调用都记成本、不扣客户积分（free）。
 */
export async function detectVideoTypeCore(S, ctx, { item = {}, srcFile, key, sentences = null, durationSec = null, hasAudio = null }) {
  const { speechVerdict } = await import('./analyze.js'); // 动态引入：analyze.js 也引用本文件，避免循环依赖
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
  const speech = speechVerdict(sents, dur, { hasAudio: audio });
  let model = null;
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
  const r = decideVideoType({ model, speech, hint: outfitHint(item) });
  return { ...r, label: VIDEO_TYPE_LABELS[r.key], at: now() };
}

/** 识别结果记在对标上（换一条再换回来不用重认） */
export function saveVideoTypeAuto(S, benchmarkId, r) {
  patchBenchmarkItem(S, benchmarkId, (cur) => ({ ...cur, videoTypeAuto: { key: r.key, reason: r.reason, by: r.by, at: r.at || now() } }));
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
