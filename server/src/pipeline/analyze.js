// 看懂原视频：客户端下载 + ffmpeg 切镜头/抽帧/切段 + 上传 → 服务端 ASR（字级时间戳）→ 视觉逐镜头标注 → LLM 汇总 → 分镜 JSON。
import { id as newId, now, j } from '../db/index.js';
import { AppError, ERR, longestCommonSubstring } from '@lj/shared';
import { probe, meanVolume } from '@lj/media';
import { NonRetryableError } from '../queue/index.js';
import { collectTexts, normalizeStyleAnchor } from './texts.js';
import { patchBenchmarkItem, stripAgentItem, ownKey } from './fetch-source.js';

const FRAME_LABEL = { first: '首帧(first)', mid: '中间帧(mid)', last: '尾帧(last)' };

/**
 * 送给 AI 看的帧（2026-12-08 拍板 P9）：客户电脑照旧抽 3 张，这里只决定送几张给 AI 看。
 * mode: auto（镜头 ≤1.5 秒 1 张、≤4 秒 2 张、更长 3 张）| 3 | 2 | 1（缺哪张就用现有的补）
 * @returns {string[]} 按 first → mid → last 排好的帧名
 */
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

export function speechIn(shot, sentences) {
  return sentences.filter((g) => { const ov = Math.min(shot.end, g.end) - Math.max(shot.start, g.start); return ov > 0.5 * Math.max(0.01, g.end - g.start); }).map((g) => g.text).join('');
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
      ctx.warn(`分出来的伴奏不能直接用（${check.reason}），成片改用节奏相近的音乐`);
      return { key: null, fallback: check.reason };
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
        // M5：确认页的「存原视频」还在跑（同一条对标）→ 等它存好再用，不让客户端再下一次；它失败了 / 等太久才回退客户端下载
        const fj = S.flow.active(p.id, 'fetch_source');
        if (fj && j(fj.payload, {}).benchmarkId === bm.id) {
          const latest = j(S.db.get('SELECT item FROM benchmarks WHERE id=?', bm.id)?.item, {}) || {};
          const tooLong = now() - (fj.created_at || 0) > 20 * 60e3;
          if (!latest.saved?.key && !latest.saved?.failed && !tooLong) ctx.yield(S.cfg.providerMode === 'mock' ? 300 : 5000, '等原视频存好');
          if (!latest.saved?.key) { try { S.queue.cancel(fj.id); } catch (_) {} } // 要回退客户端下载了，确认页那次不用再重试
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
            const prep = await prepVideo(src, { workDir: dir, segment: { max: S.cfg.segment.maxSec, min: S.cfg.segment.minSec }, onProgress: (x) => ctx.progress(0.1, x.text) });
            return await uploadPrep(prep, { source: src, prefix, upload: (k, buf) => S.storage.put(k, buf) });
          } finally { S.rmTmp(dir); }
        }
        ctx.progress(0.05, '你的电脑正在下载对标视频（用你已登录的抖音会话）');
        const m = await S.bridge.call(p.account_id, 'media.downloadAndPrep', { platform: item.platform || 'douyin', item, prefix, segment: { max: S.cfg.segment.maxSec, min: S.cfg.segment.minSec } },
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
      ctx.log(`视频 ${meta.duration} 秒，${manifest.shots.length} 个镜头，分成 ${manifest.segments.length} 段生成`);

      // 2. ASR（字级时间戳）
      ctx.progress(0.35, '识别原视频的口播');
      S.precheck(p, 0.01, '看原视频');
      const sentences = await ctx.step('asr', async () => {
        if (!meta.hasAudio) { ctx.log('原视频没有声音，跳过口播识别'); return []; }
        const url = S.cfg.providerMode === 'mock' ? '' : await S.modelUrl(manifest.sourceKey);
        const r = await S.providers.asr.transcribe({ url, durationSec: meta.duration, meta: { durationSec: meta.duration, shots: manifest.shots } });
        S.recordCost(ctx, r.cost, { kind: 'asr', note: '口播转写', label: '识别原视频口播' });
        return r.sentences;
      });
      ctx.log(`识别到 ${sentences.length} 句口播：${sentences.map((s) => s.text).join(' / ').slice(0, 80)}`);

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

      // 4. LLM 汇总（钩子、节奏、结构）
      ctx.progress(0.9, '正在整理原视频的钩子、节奏、结构');
      const analysis = await ctx.step('analysis', () => S.llm(ctx, 'analysis', { goal: p.goal, item: { ...item, ...(manifest.item || {}) }, shots, transcript: sentences }, { model: S.cfg.llm.models.analysis }));

      // 5. 分镜 + 生成段
      const segments = manifest.segments.map((s) => ({ ...s, hasFace: s.shotIndexes.some((i) => shots[i]?.vision?.faceVisible !== false) }));
      const storyboard = {
        source: { itemId: item.id, durationSec: meta.duration, width: meta.width, height: meta.height, fps: meta.fps, hasAudio: meta.hasAudio, storageKey: manifest.sourceKey, coverKey: manifest.coverKey, bgmKey, bgmFallback: bgm.fallback || '' },
        texts: collectTexts(shots),
        transcript: { provider: S.providers.asr.name, sentences },
        shots, analysis, segments,
        // 全片统一的风格锚：画质/剪辑气质/文字样式；旧的 4 个词（色调/光线/构图/氛围）作兜底
        styleAnchor: normalizeStyleAnchor(styleData, analysis?.styleAnchor),
        createdAt: now(),
      };
      S.db.tx(() => {
        S.db.run('DELETE FROM candidates WHERE project_id=?', p.id);
        S.db.run('DELETE FROM segments WHERE project_id=?', p.id);
        for (const s of segments) S.db.run('INSERT INTO segments(id,project_id,idx,start,end,duration,shot_indexes,clip_key,masked_keys,has_face,status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', newId('seg'), p.id, s.index, s.start, s.end, s.duration, s.shotIndexes, s.clipKey, {}, s.hasFace ? 1 : 0, 'pending', now());
      });
      S.db.run('UPDATE benchmarks SET analysis=? WHERE id=?', analysis, bm.id);
      S.updateProject(p.id, { storyboard, stage: 'assets' });
      S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['storyboard'] });
      ctx.progress(1, '原视频看好了');
      return { shots: shots.length, segments: segments.length };
    },
  };
}
