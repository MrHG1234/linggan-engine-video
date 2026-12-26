// 配音（TTS/声音克隆，按句缓存）+ 对口型（可替换步骤）+ 字幕 + BGM 闪避 + ffmpeg 拼接 + AIGC 标识。
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { id as newId, now, j } from '../db/index.js';
import { ERR, buildAigcMeta, aigcFfmpegArgs } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';
import { talkRefOf } from './assets.js';
import { probe, cutSegment, fitClip, joinClips, buildAudioTrack, muxFinal, buildAss, buildSrt, splitCue, findCjkFont, fontFamilyOf, synthAmbientBgm, morphJoin, ffmpeg } from '@lj/media';
import { latestScript } from './script.js';
import { applyVoiceTimeline, dissolveSeams, outLenOf, textModeOf, speechByModel, voiceoverWork } from './timeline.js';
import { voiceoverOf } from './video-type.js';
import { styledOverlays, styledSubtitle } from './texts.js';
import { segRow, speechOfSegment } from './render.js';
import { narrationOf } from './script.js';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERR as ERR2, captionLines, bareText } from '@lj/shared';
import { buildTextPlan, burnPlan } from './text-plan.js';
import { mapLimit } from './parallel.js';

// 系统加字用的素材（红色手绘箭头、彩带纸屑透明视频）
const FX_DIR = join(dirname(fileURLToPath(import.meta.url)), '../../assets/overlay');

const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 10);

/** 一句配音的指纹（文字 + 用哪个声音 + 语速）；voiceHandler 和 finalize 用同一套规则 */
export const voiceLineHash = (text, voiceId, speed) => hash(`${text}|${voiceId}|${speed}`);

/** 没选声音时用哪个：有性别就挑第一个同性别的，没有就是列表第一个 */
export const defaultVoiceId = (voices = [], gender = '') => ((gender && voices.find((v) => String(v.name).includes(gender))) || voices[0])?.id;

/** 当前作品用的声音和语速（和 voiceHandler 完全一致） */
export function voiceParams(S, p) {
  // 客户没选声音：画外旁白按原片旁白的性别配（原来一律默认女声）；原片念得慢的也慢一点（D107）
  const vo = !!p?.storyboard && voiceoverWork(S, p);
  return { voiceId: p?.settings?.voiceId || defaultVoiceId(S.providers.tts.voices, vo ? p.storyboard.narration?.gender : ''), speed: p?.settings?.voiceSpeed || (vo && p.storyboard.narration?.charsPerSec > 0 && p.storyboard.narration.charsPerSec < 3.2 ? 0.88 : 1.0) };
}

/** 哪些句子的配音已经和当前文字对不上（空文字的句子不算）→ 返回句子下标 */
export function staleVoiceLines(S, p, sc) {
  if (!sc) return [];
  const { voiceId, speed } = voiceParams(S, p);
  const have = sc.voice?.lines || [];
  const out = [];
  (sc.lines || []).forEach((l, i) => {
    if (!l.text) return;
    const h = voiceLineHash(l.text, voiceId, speed);
    if (!have.some((v) => v.index === i && v.hash === h)) out.push(i);
  });
  return out;
}

export function voiceHandler(S) {
  return {
    concurrency: 3,
    async run(ctx) {
      const p0 = S.project(ctx.payload.projectId);
      if (!latestScript(S, p0.id)) throw new NonRetryableError(ERR.BAD_INPUT, '请先改好文案');
      const dir = S.tmpDir('tts');
      let made = 0;
      try {
        // 配音期间客户可能还在改句子：每轮都按最新文案补配，直到全部对上（最多 3 轮）
        for (let pass = 0; pass < 3; pass++) {
          const p = S.project(p0.id);
          const sc = latestScript(S, p.id);
          const { voiceId, speed } = voiceParams(S, p);
          // 「clone:人物ID」= 用这个人复刻好的声音（可以 A 的脸配 B 的声音）
          const ttsVoice = String(voiceId).startsWith('clone:') ? (S.db.get('SELECT voice_id FROM portraits WHERE id=?', voiceId.slice(6))?.voice_id || S.providers.tts.voices?.[0]?.id) : voiceId;
          // 「talk:人物ID」= 照这个人说话视频里的声音念（Seed-Audio-1.5 音频参考，D96）
          let talkRef = null;
          if (String(voiceId).startsWith('talk:')) {
            const pr = S.db.get('SELECT * FROM portraits WHERE id=?', voiceId.slice(5));
            const t = pr ? await talkRefOf(S, pr).catch(() => null) : null;
            if (!t?.voiceKey) throw new NonRetryableError(ERR.BAD_INPUT, '这个人物的说话视频里没有能用的声音，换一个声音吧');
            talkRef = await S.modelUrl(t.voiceKey);
          }
          const prev = sc.voice?.lines || [];
          // 已经配好的直接用，其余的同时配几句（D103；原来一句等一句）。每句互不影响，位置在后面按真实时长统一排
          const done = new Map();
          const todo = [];
          sc.lines.forEach((l, i) => {
            if (!l.text) return;
            const h = voiceLineHash(l.text, voiceId, speed);
            const cached = prev.find((x) => x.index === i && x.hash === h);
            if (cached) done.set(i, cached); else todo.push({ l, i, h });
          });
          const inOrder = (m) => [...m.values()].sort((a, b) => a.index - b.index);
          let fresh = 0;
          await mapLimit(todo, S.cfg.tts.concurrency ?? 3, async ({ l, i, h }) => {
            ctx.checkCancel?.();
            ctx.progress(0.1 + 0.8 * (done.size / sc.lines.length), `配音 ${done.size + 1}/${sc.lines.length}`);
            S.precheck(p, talkRef ? (l.text.length / 4 / 60) * (S.cfg.tts.seedAudio?.pricePerMin ?? 1.2) : (l.text.length / 10000) * 5, '配音');
            const r = talkRef ? await S.providers.tts.synthesizeRef({ text: l.text, refUrl: talkRef, speed }) : await S.providers.tts.synthesize({ text: l.text, voice: ttsVoice, speed });
            S.recordCost(ctx, r.cost, { kind: 'tts', note: `配音第 ${i + 1} 句`, label: '配音' });
            const raw = join(dir, `l${i}_${pass}.${r.format}`);
            writeFileSync(raw, r.buffer);
            // 一律原速（2026-12-17）：不再为了塞进原句的位置加快语速；说不完就往后顺延，
            // 多出来的由片尾续拍补画面（pipeline/timeline.js applyVoiceTimeline）
            const dur = (await probe(raw)).duration;
            const file = raw;
            const key = `${S.keyPrefix(p.account_id, p.id)}/voice/l${i}_${h}.${file.split('.').pop()}`;
            await S.putFile(key, file);
            done.set(i, { index: i, hash: h, key, start: l.start, duration: Math.round(dur * 1000) / 1000 });
            fresh++;
            // 每配好一句就落库（已扣过积分）：中途余额不足 / 出错后续做，前面配好的直接复用，不重配不重扣
            S.db.run('UPDATE scripts SET voice=? WHERE id=?', { voiceId, speed, lines: inOrder(new Map([...prev.map((x) => [x.index, x]), ...done])), at: now() }, sc.id);
          });
          const out = inOrder(done);
          S.db.run('UPDATE scripts SET voice=? WHERE id=?', { voiceId, speed, lines: out, at: now() }, sc.id);
          // 按真实时长原速重排每句位置，定成片多长、片尾要不要续拍
          const tl = applyVoiceTimeline(S, p.id);
          if (tl?.tailSec) ctx.log(`口播比能用的原片长 ${tl.tailSec.toFixed(1)} 秒：片尾从最后一段的尾帧续拍补上`);
          made += fresh;
          const again = latestScript(S, p.id);
          const p2 = S.project(p.id);
          const stillStale = again.id !== sc.id || again.lines.some((l, i) => l.text && !out.some((v) => v.index === i && v.hash === voiceLineHash(l.text, p2.settings.voiceId || voiceId, p2.settings.voiceSpeed || speed)));
          if (!stillStale) break;
        }
        S.emit(p0.account_id, { type: 'script', projectId: p0.id });
        if (!ctx.payload.quiet) S.notify(p0.account_id, { projectId: p0.id, kind: 'action', title: '配音好了，可以试听', body: '不满意可以换个声音或改句子重配。接着会一段一段做视频。' });
        ctx.progress(1, '配音完成');
        return { lines: made };
      } finally { S.rmTmp(dir); }
    },
  };
}

/**
 * 背景音乐从哪儿来（纯函数，好测；D85 改：「用原片音乐」就真用原片音乐，用不了就问客户，不再悄悄换成别的）：
 * - 客户选「不要音乐」→ none；上传了自己的音乐 → upload；明确选了「节奏相近的」→ ambient。
 * - 客户选「用原片音乐」（默认）：
 *   ① 原片没有人讲话（只有背景音乐的视频）→ 原片音轨本身就是背景音乐，整条直接用；
 *   ② 原片有口播、伴奏分离出来且过了检查 → 用分出来的伴奏；
 *   ③ 分出来的伴奏没过检查（比如还残留原口播）而客户看过提示、选了「仍然用」→ 用这段伴奏；
 *   ④ 其余（分离没开 / 失败 / 残留人声还没表态）→ ask：合成前停下来告诉客户原因，让客户重新选。
 *   有口播的原片任何情况下都不会把原音轨整条当背景音乐（那会把原作者的口播叠进成片）。
 * @returns {{kind: 'upload'|'none'|'original'|'ambient'|'ask', key?: string, assetId?: string, reason?: string, canAccept?: boolean}}
 */
export function pickBgm({ opts = {}, src = {}, hasSpeech = true, modelAudio = false } = {}) {
  const b = opts?.bgm || {};
  const mode = b.mode || 'original';
  if (mode === 'none') return { kind: 'none' };
  if (mode === 'upload') return b.assetId ? { kind: 'upload', assetId: b.assetId } : { kind: 'ask', reason: '还没上传音乐', canAccept: false };
  if (mode === 'licensed' || mode === 'ambient') return b.assetId ? { kind: 'upload', assetId: b.assetId } : { kind: 'ambient' };
  // 口播作品（2026-12-18）：每段视频自带人物说话的声音（照原片），成片直接用它，不再另叠原片伴奏
  if (modelAudio) return { kind: 'model' };
  if (src?.hasAudio === false) return { kind: 'ask', reason: '原片没有声音', canAccept: false };
  if (hasSpeech === false && src?.storageKey) return { kind: 'original', key: src.storageKey, whole: true };
  if (src?.bgmKey && src.bgmKey !== src.storageKey) return { kind: 'original', key: src.bgmKey };
  if (b.acceptResidue && src?.bgmCheckKey && src.bgmCheckKey !== src.storageKey) return { kind: 'original', key: src.bgmCheckKey, residue: true };
  return { kind: 'ask', reason: src?.bgmFallback || '原片音乐没分离出来', canAccept: !!(src?.bgmCheckKey && src.bgmCheckKey !== src.storageKey) };
}

/**
 * 这条作品合成时会用什么音乐（手动 /finalize、自动合成、projectView 共用同一套判定，别写两套）。
 * 没看完原片（没有 storyboard.source）时返回 null。
 */
export function musicPlan(p, opts = {}) {
  if (!p?.storyboard?.source) return null;
  return pickBgm({ opts: { bgm: p.settings?.bgm || { mode: 'original' }, ...opts }, src: p.storyboard.source, hasSpeech: narrationOf(p.storyboard).present, modelAudio: !!p.storyboard?.timeline?.custom && p.settings?.speechMode !== 'tts' && !voiceoverOf(p.storyboard, p.settings) });
}

/** 「原片音乐用不了」的原因 → 给客户看的一句话 */
export function bgmAskText(plan) {
  const why = {
    残留人声: '从原片分出来的背景音乐里还能听到原来的说话声',
    时长不对: '从原片分出来的背景音乐时长对不上',
    几乎没声音: '从原片分出来的背景音乐几乎没有声音',
    原片没有声音: '原片本身没有声音',
    还没上传音乐: '你选了用自己的音乐，但还没上传',
  }[plan?.reason] || '原片的背景音乐这次没能单独分出来';
  return `${why}，合成前请选一下用什么音乐`;
}

/**
 * 段与段之间的接缝怎么接（纯函数，好测）：
 * 原片同一个镜头被切成了两段（前一段最后一个镜头 = 后一段第一个镜头）→ 原片在这里是连续画面，加 fade 秒交叉淡化，
 * 把两段生成结果之间那一下轻微的跳动抹平；原片本来就是在这里切镜头的 → 硬切（0）。
 * @returns {number[]} 长度 = 段数 - 1
 */
export function composeSeams(segs, fade = 0.2) {
  const out = [];
  for (let i = 1; i < segs.length; i++) {
    const a = segs[i - 1].shot_indexes || [];
    const b = segs[i].shot_indexes || [];
    out.push(fade > 0 && a.length && b.length && a[a.length - 1] === b[0] ? fade : 0);
  }
  return out;
}

export function composeHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const segs = S.db.all('SELECT id FROM segments WHERE project_id=? ORDER BY idx', p.id).map((r) => segRow(S, r.id));
      const cidOf = (s) => s.final_candidate_id || s.chosen_candidate_id;
      const missing = segs.filter((s) => !cidOf(s));
      if (!segs.length) throw new NonRetryableError(ERR.BAD_INPUT, '还没有生成任何镜头');
      if (missing.length) throw new NonRetryableError(ERR.BAD_INPUT, `第 ${missing.map((s) => s.idx + 1).join('、')} 段还没做好`);
      const sc = latestScript(S, p.id);
      const src = p.storyboard.source;
      const vertical = (src.height || 1920) >= (src.width || 1080);
      const W = vertical ? 1080 : 1920, H = vertical ? 1920 : 1080;
      // D-c：成片画面不叠任何「AI 生成」角标（隐式元数据照写）；options 也不接受 label
      const opts = { subtitles: p.settings.subtitles !== false, label: false, bgm: p.settings.bgm || { mode: 'original' }, ...ctx.payload.options };
      opts.label = false;
      const dir = S.tmpDir('compose');
      const version = (S.db.get('SELECT MAX(version) v FROM renders WHERE project_id=?', p.id)?.v || 0) + 1;
      const rid = newId('rnd');
      // M10：实际用哪种音乐（original / ambient / upload / none）记进 renders.options.bgmUsed，成片页按实际显示
      // 画外旁白（D107）：声音是系统配音 + 原片音乐，时间轴照原片；只有画面和字的做法跟口播作品一样
      const vo = voiceoverWork(S, p);
      const speechMode = speechByModel(S, p) && !vo;
      const plan = pickBgm({ opts, src, hasSpeech: narrationOf(p.storyboard).present, modelAudio: speechMode });
      // D85：原片音乐用不了时不悄悄换，停下来让客户选（接口 /finalize 会先拦一次，这里兜底）
      if (plan.kind === 'ask') throw new NonRetryableError(ERR.BAD_INPUT, bgmAskText(plan));
      S.db.run('INSERT INTO renders(id,project_id,version,status,options,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', rid, p.id, version, 'running', { ...opts, bgmUsed: plan.kind }, now(), now());
      try {
        // 1. 镜头：用每段已好的那一版（已按最新配音对好口型）；统一分辨率帧率，并对齐到原段时长（保持原片节奏）
        //    D84 不卡顿：时长差用整段均匀变速补（不再末帧定格）、24→30 帧用运动插帧（不再重复帧）、
        //    同一个镜头被切成两段的接缝加短交叉淡化（原片本来就是硬切的地方保持硬切）
        const cc = S.cfg.compose || {};
        // 口播作品：每段按自己生成出来的长度拼（人物说话的声音在片子里，不能变速），硬切、不交叉淡化
        const fades = vo ? dissolveSeams(p.storyboard, segs) : [];
        const seams = speechMode ? [] : composeSeams(segs, cc.seamFade ?? 0.2).map((x, i) => fades[i] || x);
        if (fades.some((x) => x > 0)) ctx.log(`原片 ${fades.filter((x) => x > 0).length} 处叠化转场照样做了`);
        const clips = [];
        const clipAudio = []; // 口播作品：每段自带的声音 + 它在成片里的起点
        const place = []; // 口播作品：每段在成片里的位置（有没有声音都记，字幕花字计划用）
        let cursor = 0;
        let speechFps = 0;
        let wholeFps = 0; // 整条生成（卡点变装 / 商品换物）：各段统一用模型自己的帧率
        const wholeTake = !!(p.storyboard?.outfitWhole || p.storyboard?.productWhole);
        for (const s of segs) {
          ctx.progress(0.05 + 0.4 * (s.idx / segs.length), `整理第 ${s.idx + 1}/${segs.length} 段画面`);
          if (speechMode && s.kind === 'tail') {
            let say = '';
            try { say = speechOfSegment(S, p, s).text || ''; } catch (_) {}
            if (!say.trim()) { ctx.log(`第 ${s.idx + 1} 段片尾续拍没有要说的话（前一段已经说完了），不放进成片`); continue; }
          }
          const c = S.db.get('SELECT * FROM candidates WHERE id=?', cidOf(s));
          let local = await S.localCopy(c.lipsync_key || c.video_key, dir);
          // 片尾续拍：引擎按整秒生成（至少 2 秒），只取需要的那几秒，不靠变速凑
          if (s.kind === 'tail') local = await cutSegment(local, 0, s.duration, join(dir, `tail_${s.idx}.mp4`));
          if (speechMode) {
            const info = await probe(local);
            // 口播作品（D96）：按模型自己的帧率出片、不插帧（插帧 + 硬拼会一顿一顿）；接缝在下面 morphJoin 里做过渡
            speechFps = speechFps || Math.round(info.fps || 24);
            const r = await fitClip(local, join(dir, `n_${s.idx}.mp4`), { width: W, height: H, fps: speechFps, interp: 'none' });
            const d = (await probe(r.out)).duration;
            if (info.hasAudio) clipAudio.push({ file: local, start: cursor, duration: d, seg: s });
            else ctx.warn(`第 ${s.idx + 1} 段视频里没有声音`);
            place.push({ seg: s, start: cursor, duration: d, file: info.hasAudio ? local : null, words: j(c.qc, {})?.speech?.words || null });
            cursor += d;
            clips.push(r.out);
            continue;
          }
          // 卡点变装整条生成（2026-12-19）：模型生成的每一帧原样保留——不插帧、不补重复帧、不变速，按模型自己的帧率出片，
          // 只剪到原片长度、放大到成片尺寸。12-19 线上 prj_00c29e0e：生成的 8 次转场全有特效、和原片差 ≤ 0.05 秒，
          // 之前「24 转 30 帧混合补帧」把其中 3 次的甩动帧弄成重复帧、还一顿一顿的，比原样更差
          let interp = cc.interp || 'mci';
          let fps = 30;
          // 商品换物整条生成（D100）同理：模型按原片的动作和节奏生成，按自己的帧率原样出片、只剪到原片长度
          if (wholeTake) {
            wholeFps = wholeFps || Math.round((await probe(local)).fps || 24);
            fps = wholeFps;
            if (s.kind !== 'tail') local = await cutSegment(local, 0, s.duration, join(dir, `whole_${s.idx}.mp4`), { audio: false });
            interp = 'none';
            ctx.log(`${s.kind === 'tail' ? `第 ${s.idx + 1} 段片尾续拍` : '整条视频'}原样出片：${fps} 帧，不插帧、不变速`);
          }
          // 旁白作品：按模型自己的帧率出片，不插帧（插帧会一顿一顿，同 D96）
          if (vo) { wholeFps = wholeFps || Math.round((await probe(local)).fps || 24); fps = wholeFps; interp = 'none'; place.push({ seg: s, start: cursor, duration: s.duration, file: null, words: null }); cursor += s.duration; }
          const i = segs.indexOf(s);
          const target = s.duration + (seams[i - 1] || 0) / 2 + (seams[i] || 0) / 2;
          const r = await fitClip(local, join(dir, `n_${s.idx}.mp4`), { width: W, height: H, fps, duration: target, interp, maxStretch: wholeTake ? 0 : cc.maxStretch ?? 0.15 });
          if (r.padSec > 0.05) ctx.warn(`第 ${s.idx + 1} 段生成画面和原段时长差得多，末尾定格补了 ${r.padSec} 秒`);
          clips.push(r.out);
        }
        let video;
        if (speechMode && clips.length > 1 && cc.speechMorph !== false) {
          // 口播分段的接缝（D96）：都在句子之间的停顿上，前后各 3 帧换成变形过渡；原片在那儿本来就是换镜头的照旧硬切
          const shotEnds = (p.storyboard.shots || []).map((x) => Number(x.end));
          const hard = segs.slice(0, -1).map((s) => shotEnds.some((t) => Math.abs(t - Number(s.end)) < 0.15));
          const mj = await morphJoin(clips, join(dir, 'video.mp4'), { k: 3, fps: speechFps || 24, tmpDir: dir, hard });
          video = mj.out;
          ctx.log(`口播接缝：${mj.bridged} 处做了过渡${hard.some(Boolean) ? `，${hard.filter(Boolean).length} 处原片本来就是换镜头、照旧硬切` : ''}`);
          // 每段声音在接缝处淡入淡出一下（停顿里，不会切到字）
          for (const [i, a] of clipAudio.entries()) {
            const fadeIn = i > 0 ? 'afade=t=in:d=0.04' : '';
            const fadeOut = i < clipAudio.length - 1 ? `afade=t=out:st=${Math.max(0, a.duration - 0.06).toFixed(3)}:d=0.06` : '';
            const af = [fadeIn, fadeOut].filter(Boolean).join(',');
            if (!af) continue;
            const f = join(dir, `sa_${i}.m4a`);
            try { await ffmpeg(['-i', a.file, '-vn', '-af', af, '-c:a', 'aac', '-b:a', '160k', f]); a.file = f; } catch (_) {}
          }
        } else video = await joinClips(clips, join(dir, 'video.mp4'), { seams });
        let total = (await probe(video)).duration;
        // 口播长度适配：客户的稿子比原片短，说完就收（截在配音结束 + 1 秒）
        const want = outLenOf(S.project(p.id).storyboard);
        if (!speechMode && want > 0 && want < total - 0.05) {
          const cut = await cutSegment(video, 0, want, join(dir, 'video_cut.mp4'), { audio: false });
          video = cut;
          total = (await probe(video)).duration;
        }

        // 2. 音轨：配音按原句时间放置 + BGM 闪避 + 响度归一
        ctx.progress(0.55, '混音：口播 + 背景音乐');
        const voiceLines = [];
        if (!speechMode) for (const v of sc?.voice?.lines || []) voiceLines.push({ file: await S.localCopy(v.key, dir), start: v.start, duration: v.duration, index: v.index });
        let bgm = null;
        // 音乐：默认用分出来的原片伴奏（过了检查才有）；没有就用节奏相近的可商用音乐（节奏按原片镜头切换快慢估）
        const avgShot = (p.storyboard.shots || []).reduce((a, x) => a + x.duration, 0) / Math.max(1, (p.storyboard.shots || []).length);
        const bpm = Math.round(Math.max(80, Math.min(140, 60 / Math.max(0.4, avgShot) * 2)));
        if (plan.kind === 'upload') bgm = await S.localCopy(S.asset(plan.assetId, p.account_id).storage_key, dir);
        else if (plan.kind === 'original') bgm = await S.localCopy(plan.key, dir);
        else if (plan.kind === 'ambient') bgm = await synthAmbientBgm(join(dir, 'bgm.m4a'), { duration: Math.ceil(total) + 2, bpm });
        const audio = speechMode
          ? await buildAudioTrack({ lines: clipAudio.map((x) => ({ file: x.file, start: x.start })), duration: total, bgm, bgmVolume: 0.12, out: join(dir, 'audio.m4a') })
          : await buildAudioTrack({ lines: voiceLines, duration: total, bgm, bgmVolume: vo ? 0.28 : voiceLines.length ? 0.16 : 0.35, // 旁白类的片子音乐本来就占一半，压太低就没气氛了
            out: join(dir, 'audio.m4a') });

        // 3. 字幕（按实际配音时长）
        const cues = [];
        for (const v of voiceLines) { const l = sc.lines[v.index]; cues.push(...splitCue({ text: l.text, start: v.start, end: v.start + v.duration })); }
        // 口播作品的字幕文件（画面里的字是模型画的，这里只给 srt 下载用）：每段的句子按字数摊在这一段的时长里
        if (speechMode) {
          let at = 0;
          for (const s of segs) {
            const ca = clipAudio.find((x) => x.seg === s);
            const d = ca ? ca.duration : 0; const start = ca ? ca.start : at;
            const own = speechOfSegment(S, p, s).lines;
            const chars = own.reduce((a, l) => a + [...l.text].length, 0) || 1;
            let t = start;
            for (const l of own) { const len = (d * [...l.text].length) / chars; cues.push(...splitCue({ text: l.text, start: t, end: t + len })); t += len; }
            at = start + d;
          }
        }
        const font = findCjkFont(S.cfg.fontFile);
        const ass = join(dir, 'sub.ass');
        // 花字内容按契约，样式和位置按全片统一的风格锚（参考原片气质，不逐处照抄）；模型直接写字路径时画面里已经有字，不再叠
        const contract = p.settings.textContract || [];
        const anchor = p.storyboard.styleAnchor || p.storyboard.analysis?.styleAnchor;
        // 字幕和花字交给视频模型画的作品（textMode=model）：画面里已经有字，这里字幕、花字都不叠
        const tmode = textModeOf(S, p);
        const planText = tmode === 'plan' && (speechMode || vo);
        const modelText = tmode === 'model' || planText; // 无字版：老的叠字逻辑不用（字由下面的字幕花字计划加）
        const overlays = !modelText ? styledOverlays(contract, anchor) : [];
        const sub = styledSubtitle(anchor, contract);
        writeFileSync(ass, buildAss(opts.subtitles && !modelText ? cues : [], { width: W, height: H, font: fontFamilyOf(font), fontSize: Math.round(H / 30), overlays, subtitleY: sub.y, subtitleStyle: { color: sub.color, stroke: sub.stroke, bold: sub.bold } }));
        const srt = buildSrt(cues);

        // 4. 合成 + AIGC 隐式标识（元数据）+ 显式角标
        ctx.progress(0.75, '合成成片并写入 AIGC 标识');
        const aigc = buildAigcMeta({ producer: S.cfg.aigc.producer, produceId: rid, digestSource: `${rid}|${p.id}|${now()}` });
        const out = join(dir, 'final.mp4');
        const base = `${S.keyPrefix(p.account_id, p.id)}/exports/v${version}`;
        let srtText = srt;
        let extra = {};
        const checks = composeChecks(S, segs.map((s) => ({ idx: s.idx, qc: j(S.db.get('SELECT qc FROM candidates WHERE id=?', cidOf(s))?.qc, null) })));
        // 客户给了产品，但原片从头到尾没展示过产品：新片照原片走，不会出现产品，要说清楚
        const own = segs.filter((s) => s.kind !== 'tail');
        if (p.product?.name && own.length && own.every((s) => S.project(p.id).storyboard?.speechSeg?.[s.id]?.productShown === false)) checks.push(`原片画面里没有展示产品，成片照原片做，所以画面里也没有出现「${p.product.name}」`);
        if (planText) {
          // D98 无字版 + 系统加字：先出无字版，再按「字幕花字计划」把字、标签、箭头、彩带烧进去当成片；计划另存一份（剪映工程用同一份）
          ctx.progress(0.78, '按原片的样式加字幕和花字');
          const clean = join(dir, 'clean.mp4');
          await muxFinal({ video, audio, ass: null, fontsDir: null, labelText: null, fontFile: font, metadataArgs: aigcFfmpegArgs(aigc), out: clean });
          const textPlan = await composeTextPlan(S, ctx, p, { video, segs, place, total, dir, W, H, voice: vo ? voiceLines.map((v) => ({ ...v, text: sc.lines.find((l) => l.index === v.index)?.text ?? sc.lines[v.index]?.text ?? '' })) : null });
          const burned = join(dir, 'video_text.mp4');
          await burnPlan({ video, plan: textPlan, out: burned, dir, fontsDir: font ? dirname(font) : null, assets: { arrow: join(FX_DIR, 'arrow.png'), confetti: join(FX_DIR, 'confetti.mov') } });
          await muxFinal({ video: burned, audio, ass: null, fontsDir: null, labelText: null, fontFile: font, metadataArgs: aigcFfmpegArgs(aigc), out });
          await S.putFile(`${base}/无字版.mp4`, clean);
          await S.putBuffer(`${base}/字幕花字计划.json`, Buffer.from(JSON.stringify(textPlan, null, 1)));
          const subs = textPlan.items.filter((x) => x.type === 'subtitle');
          if (subs.length) srtText = buildSrt(subs.map((x) => ({ text: x.text, start: x.start, end: x.end })));
          extra = { cleanKey: `${base}/无字版.mp4`, planKey: `${base}/字幕花字计划.json` };
          // 字幕和口播稿对一遍：少了两成以上的字就提醒（正常只会差开头那句由标题显示的「哈喽」）
          const wantChars = segs.reduce((a, s) => { try { return a + bareText(speechOfSegment(S, p, s).text).length; } catch (_) { return a; } }, 0);
          const gotChars = subs.reduce((a, x) => a + bareText(x.text).length, 0);
          if (opts.subtitles !== false && subs.length && gotChars < wantChars * 0.8) checks.push('字幕比口播少了几句');
          ctx.log(`成片按原片样式加了 ${subs.length} 条字幕、${textPlan.items.filter((x) => ['title', 'huazi'].includes(x.type)).length} 条标题花字、${textPlan.items.filter((x) => x.type === 'label').length} 个产品标签、${textPlan.items.filter((x) => x.type === 'arrow').length} 个箭头${textPlan.items.some((x) => x.type === 'effect') ? '、彩带' : ''}；无字版另存一份`);
        } else {
          await muxFinal({ video, audio, ass: (opts.subtitles && !modelText && cues.length) || overlays.length ? ass : null, fontsDir: font ? dirname(font) : null, labelText: null, fontFile: font, metadataArgs: aigcFfmpegArgs(aigc), out });
        }
        await S.putFile(`${base}/成片.mp4`, out);
        await S.putBuffer(`${base}/字幕.srt`, Buffer.from(srtText));
        if (checks.length) { extra.checks = checks; ctx.warn(`成片里可能有没换对的地方：${checks.join('；')}`); }
        if (Object.keys(extra).length) S.db.run('UPDATE renders SET options=? WHERE id=?', { ...(S.db.get('SELECT options FROM renders WHERE id=?', rid)?.options ? j(S.db.get('SELECT options FROM renders WHERE id=?', rid).options, {}) : {}), ...extra }, rid);
        const scriptTxt = [`标题：${sc?.title || ''}`, `话题：${(sc?.hashtags || []).join(' ')}`, '', ...(sc?.lines || []).filter((l) => l.text).map((l) => `[${l.start.toFixed(1)}s] ${l.text}`), '', '发布提示：请在抖音发布页「高级设置」里勾选「内容由 AI 生成」声明。'].join('\n');
        await S.putBuffer(`${base}/口播稿.txt`, Buffer.from(scriptTxt));
        const { extractFrame } = await import('@lj/media');
        await S.putFile(`${base}/封面.jpg`, await extractFrame(out, Math.min(1, total / 2), join(dir, 'cover.jpg'), { width: 720 }));
        S.db.run('UPDATE renders SET status=?, video_key=?, srt_key=?, script_key=?, cover_key=?, duration=?, aigc=?, updated_at=? WHERE id=?', 'succeeded', `${base}/成片.mp4`, `${base}/字幕.srt`, `${base}/口播稿.txt`, `${base}/封面.jpg`, total, aigc, now(), rid);
        const keepDays = S.cfg.retentionDays || 15;
        S.updateProject(p.id, { stage: 'export', state: 'done', finished_at: now(), expires_at: now() + keepDays * 86400e3, reminded_at: null });
        S.notify(p.account_id, { projectId: p.id, kind: 'done', title: `成片 v${version} 已就绪`, body: checks.length ? `时长 ${total.toFixed(1)} 秒。自动检查发现可能没换好的地方：${checks[0]}，发布前先看一眼。` : `时长 ${total.toFixed(1)} 秒，可以预览、下载，自己去抖音发布。` });
        // 成片完成：客户端自动存到本地文件夹
        S.queue.enqueue({ type: 'save_local', accountId: p.account_id, projectId: p.id, payload: { renderId: rid }, idempotencyKey: `save:${rid}`, maxAttempts: 5 });
        ctx.progress(1, '成片已就绪');
        return { renderId: rid, version, duration: total };
      } catch (e) {
        S.db.run('UPDATE renders SET status=?, error=?, updated_at=? WHERE id=?', 'failed', e.message, now(), rid);
        throw e;
      } finally { S.rmTmp(dir); }
    },
  };
}

/**
 * 每段自动检查里「没换对」的地方汇总成给客户看的几句话（D107：没换对的不当成好片交出去；只提醒，不自动重做）。
 * 只收明确没换对的几类和口播说错；分数低但说不清哪里不对的不列。
 */
const CHECK_TYPES = new Set(['smear', 'extra', 'mouth', 'scene', 'person', 'speech', 'mask_bar']);
export function composeChecks(S, list) {
  const out = [];
  for (const { idx, qc } of list) {
    const items = (Array.isArray(qc?.issues) ? qc.issues : []).filter((x) => x && typeof x === 'object' && x.severity === 'high' && CHECK_TYPES.has(x.type)).map((x) => String(x.issue || '').trim().replace(/[。；\s]+$/, '')).filter(Boolean);
    for (const t of [...new Set(items)].slice(0, 3)) out.push(`${list.length > 1 ? `第 ${idx + 1} 段：` : ''}${t.length > 70 ? `${t.slice(0, 69)}…` : t}`);
  }
  return out.slice(0, 8);
}

/**
 * 字幕花字计划（D98）：每段（原片 from~to → 成片 newStart~+newDur）带上这一段的字幕规划和它自己的声音（按停顿分字幕时间）；
 * 片尾续拍没有规划，按标点把它要说的话拆成字幕；箭头对准新片里的产品；标签小图标用产品图。
 */
export async function composeTextPlan(S, ctx, p, { video, segs, place = [], total, dir, W, H, voice = null }) {
  const sbAll = S.project(p.id).storyboard || {};
  const info = [];
  for (const s of segs) {
    const ca = place.find((x) => x.seg === s || x.seg?.id === s.id);
    if (!ca) continue;
    let plan = sbAll.speechSeg?.[s.id] || null;
    if (voice) { info.push({ from: Number(s.start), to: Number(s.end), newStart: ca.start, newDur: ca.duration, plan: { ...(plan || {}), subs: [] }, audio: null, text: '', words: null }); continue; }
    if (!plan?.subs?.length) {
      let text = '';
      try { text = speechOfSegment(S, p, s).text || ''; } catch (_) {}
      plan = { ...(plan || {}), subs: text ? captionLines(text).map((t) => ({ text: t, highlight: '' })) : [] };
    }
    let text = '';
    try { text = speechOfSegment(S, p, s).text || ''; } catch (_) {}
    info.push({ from: Number(s.start), to: Number(s.end), newStart: ca.start, newDur: ca.duration, plan, audio: ca.file || null, text, words: ca.words || null });
  }
  // 画外旁白：一句话会跨好几个镜头，字幕不按画面分段，按每句配音自己的时间出（capsOnly：只排字幕，不参与画面时间换算）
  for (const v of voice || []) if (String(v.text).trim()) info.push({ capsOnly: true, from: v.start, to: v.start + v.duration, newStart: v.start, newDur: v.duration, plan: { subs: captionLines(v.text).map((t) => ({ text: t, highlight: '' })) }, audio: v.file, text: v.text, words: null });
  const tracks = sbAll.overlays?.tracks || [];
  ctx.log(`字幕花字计划：${segs.length} 段、原片记下的字和贴纸 ${tracks.length} 处`);
  // 标签小图标：产品第一张图裁成方块
  let iconFile = null;
  try {
    const aid = p.product?.assetIds?.[0];
    if (aid) {
      const src = await S.localCopy(S.asset(aid, p.account_id).storage_key, dir);
      iconFile = join(dir, 'label_icon.png');
      await ffmpeg(['-i', src, '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=160:160", iconFile]);
    }
  } catch (_) { iconFile = null; }
  const { extractFrame, toDataUrl } = await import('@lj/media');
  const locate = async (t) => {
    const f = await extractFrame(video, Math.max(0, Math.min(total - 0.1, t)), join(dir, `loc_${Math.round(t * 100)}.jpg`), { width: 540 });
    const r = await S.llm(ctx, 'productLocate', { productName: p.product?.name || '产品' }, { vision: true, images: [{ url: await toDataUrl(f, { maxEdge: 960 }), label: `第 ${t.toFixed(1)} 秒` }], label: '合成成片' });
    const b = Array.isArray(r?.box) ? r.box.map((x) => Number(x) / 1000) : null;
    return b && b[2] > b[0] && b[3] > b[1] ? b : null;
  };
  try {
    return await buildTextPlan({ width: W, height: H, duration: total, segs: info, tracks, locate, productName: p.product?.name || '', iconFile });
  } catch (e) {
    if (e?.code === ERR2.INSUFFICIENT_CREDITS) throw e;
    ctx.warn(`花字和箭头没排出来，只加字幕：${e.message}`);
    return buildTextPlan({ width: W, height: H, duration: total, segs: info, tracks: [], productName: '' });
  }
}
