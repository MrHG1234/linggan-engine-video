// 配音（TTS/声音克隆，按句缓存）+ 对口型（可替换步骤）+ 字幕 + BGM 闪避 + ffmpeg 拼接 + AIGC 标识。
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { id as newId, now, j } from '../db/index.js';
import { ERR, buildAigcMeta, aigcFfmpegArgs } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';
import { probe, fitAudio, normalizeClip, concatClips, buildAudioTrack, muxFinal, buildAss, buildSrt, splitCue, findCjkFont, fontFamilyOf, synthAmbientBgm } from '@lj/media';
import { latestScript } from './script.js';
import { styledOverlays, styledSubtitle } from './texts.js';
import { segRow } from './render.js';
import { dirname } from 'node:path';

const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 10);

/** 一句配音的指纹（文字 + 用哪个声音 + 语速）；voiceHandler 和 finalize 用同一套规则 */
export const voiceLineHash = (text, voiceId, speed) => hash(`${text}|${voiceId}|${speed}`);

/** 当前作品用的声音和语速（和 voiceHandler 完全一致） */
export function voiceParams(S, p) {
  return { voiceId: p?.settings?.voiceId || (S.providers.tts.voices?.[0]?.id), speed: p?.settings?.voiceSpeed || 1.0 };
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
          const prev = sc.voice?.lines || [];
          const out = [];
          let fresh = 0;
          const total = p.storyboard?.source?.durationSec || sc.lines.at(-1)?.end || 0;
          for (let i = 0; i < sc.lines.length; i++) {
            const l = sc.lines[i];
            if (!l.text) continue;
            const h = voiceLineHash(l.text, voiceId, speed);
            const cached = prev.find((x) => x.index === i && x.hash === h);
            if (cached) { out.push(cached); continue; }
            ctx.progress(0.1 + 0.8 * (i / sc.lines.length), `配音 ${i + 1}/${sc.lines.length}`);
            S.precheck(p, (l.text.length / 10000) * 5, '配音');
            const r = await S.providers.tts.synthesize({ text: l.text, voice: ttsVoice, speed });
            S.recordCost(ctx, r.cost, { kind: 'tts', note: `配音第 ${i + 1} 句`, label: '配音' });
            const raw = join(dir, `l${i}_${pass}.${r.format}`);
            writeFileSync(raw, r.buffer);
            let dur = (await probe(raw)).duration;
            const next = sc.lines.slice(i + 1).find((x) => x.text);
            const slot = Math.max(0.6, (next ? next.start : total) - l.start - 0.08);
            let file = raw;
            if (dur > slot) {
              const ratio = Math.min(1.5, dur / slot);
              file = await fitAudio(raw, join(dir, `l${i}_${pass}_fit.wav`), ratio);
              ctx.log(`第 ${i + 1} 句配音偏长，已稍微加快语速以对齐原片节奏${dur / slot > 1.5 ? '（仍略长，建议缩短这句）' : ''}`);
              dur = (await probe(file)).duration;
            }
            const key = `${S.keyPrefix(p.account_id, p.id)}/voice/l${i}_${h}.${file.split('.').pop()}`;
            await S.putFile(key, file);
            out.push({ index: i, hash: h, key, start: l.start, duration: Math.round(dur * 1000) / 1000 });
            fresh++;
            // 每配好一句就落库（已扣过积分）：中途余额不足 / 出错后续做，前面配好的直接复用，不重配不重扣
            S.db.run('UPDATE scripts SET voice=? WHERE id=?', { voiceId, speed, lines: [...out, ...prev.filter((x) => x.index > i)], at: now() }, sc.id);
          }
          S.db.run('UPDATE scripts SET voice=? WHERE id=?', { voiceId, speed, lines: out, at: now() }, sc.id);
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
 * 背景音乐从哪儿来（纯函数，好测；2026-12-08 拍板 P3）：
 * - 客户上传 → upload；客户选「不要音乐」→ none；
 * - 只有「分出来的原片伴奏」才可能 original，而且必须不等于原片音轨（src.storageKey）——
 *   任何情况下都不会把原音轨整段当背景音乐（那会把原口播叠进来）；
 * - 其余一律 ambient（节奏相近的可商用环境音乐）。
 * @returns {{kind: 'upload'|'none'|'original'|'ambient', key?: string, assetId?: string}}
 */
export function pickBgm({ opts = {}, src = {} } = {}) {
  // 统一枚举：original（原片伴奏）｜licensed / ambient（节奏相近的可商用音乐）｜none（不放）｜upload（客户的音乐）
  const mode = opts?.bgm?.mode || 'original';
  if (mode === 'upload' && opts?.bgm?.assetId) return { kind: 'upload', assetId: opts.bgm.assetId };
  if (mode === 'none') return { kind: 'none' };
  if ((mode === 'licensed' || mode === 'ambient') && !opts?.bgm?.assetId) return { kind: 'ambient' };
  if (mode === 'upload' && !opts?.bgm?.assetId) return { kind: 'ambient' };
  if (src?.bgmKey && src.bgmKey !== src.storageKey) return { kind: 'original', key: src.bgmKey };
  return { kind: 'ambient' };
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
      const plan = pickBgm({ opts, src });
      S.db.run('INSERT INTO renders(id,project_id,version,status,options,created_at,updated_at) VALUES(?,?,?,?,?,?,?)', rid, p.id, version, 'running', { ...opts, bgmUsed: plan.kind }, now(), now());
      try {
        // 1. 镜头：用每段已好的那一版（已按最新配音对好口型）；统一分辨率帧率，并对齐到原段时长（保持原片节奏）
        const clips = [];
        for (const s of segs) {
          ctx.progress(0.05 + 0.4 * (s.idx / segs.length), `整理第 ${s.idx + 1}/${segs.length} 段画面`);
          const c = S.db.get('SELECT * FROM candidates WHERE id=?', cidOf(s));
          const local = await S.localCopy(c.lipsync_key || c.video_key, dir);
          clips.push(await normalizeClip(local, join(dir, `n_${s.idx}.mp4`), { width: W, height: H, fps: 30, duration: s.duration }));
        }
        const video = await concatClips(clips, join(dir, 'video.mp4'));
        const total = (await probe(video)).duration;

        // 2. 音轨：配音按原句时间放置 + BGM 闪避 + 响度归一
        ctx.progress(0.55, '混音：口播 + 背景音乐');
        const voiceLines = [];
        for (const v of sc?.voice?.lines || []) voiceLines.push({ file: await S.localCopy(v.key, dir), start: v.start, duration: v.duration, index: v.index });
        let bgm = null;
        // 音乐：默认用分出来的原片伴奏（过了检查才有）；没有就用节奏相近的可商用音乐（节奏按原片镜头切换快慢估）
        const avgShot = (p.storyboard.shots || []).reduce((a, x) => a + x.duration, 0) / Math.max(1, (p.storyboard.shots || []).length);
        const bpm = Math.round(Math.max(80, Math.min(140, 60 / Math.max(0.4, avgShot) * 2)));
        if (plan.kind === 'upload') bgm = await S.localCopy(S.asset(plan.assetId, p.account_id).storage_key, dir);
        else if (plan.kind === 'original') bgm = await S.localCopy(plan.key, dir);
        else if (plan.kind === 'ambient') bgm = await synthAmbientBgm(join(dir, 'bgm.m4a'), { duration: Math.ceil(total) + 2, bpm });
        const audio = await buildAudioTrack({ lines: voiceLines, duration: total, bgm, bgmVolume: voiceLines.length ? 0.16 : 0.35, out: join(dir, 'audio.m4a') });

        // 3. 字幕（按实际配音时长）
        const cues = [];
        for (const v of voiceLines) { const l = sc.lines[v.index]; cues.push(...splitCue({ text: l.text, start: v.start, end: v.start + v.duration })); }
        const font = findCjkFont(S.cfg.fontFile);
        const ass = join(dir, 'sub.ass');
        // 花字内容按契约，样式和位置按全片统一的风格锚（参考原片气质，不逐处照抄）；模型直接写字路径时画面里已经有字，不再叠
        const contract = p.settings.textContract || [];
        const anchor = p.storyboard.styleAnchor || p.storyboard.analysis?.styleAnchor;
        const overlays = S.cfg.textRenderMode === 'overlay' ? styledOverlays(contract, anchor) : [];
        const sub = styledSubtitle(anchor, contract);
        writeFileSync(ass, buildAss(opts.subtitles ? cues : [], { width: W, height: H, font: fontFamilyOf(font), fontSize: Math.round(H / 30), overlays, subtitleY: sub.y, subtitleStyle: { color: sub.color, stroke: sub.stroke, bold: sub.bold } }));
        const srt = buildSrt(cues);

        // 4. 合成 + AIGC 隐式标识（元数据）+ 显式角标
        ctx.progress(0.75, '合成成片并写入 AIGC 标识');
        const aigc = buildAigcMeta({ producer: S.cfg.aigc.producer, produceId: rid, digestSource: `${rid}|${p.id}|${now()}` });
        const out = join(dir, 'final.mp4');
        await muxFinal({ video, audio, ass: (opts.subtitles && cues.length) || overlays.length ? ass : null, fontsDir: font ? dirname(font) : null, labelText: null, fontFile: font, metadataArgs: aigcFfmpegArgs(aigc), out });
        const base = `${S.keyPrefix(p.account_id, p.id)}/exports/v${version}`;
        await S.putFile(`${base}/成片.mp4`, out);
        await S.putBuffer(`${base}/字幕.srt`, Buffer.from(srt));
        const scriptTxt = [`标题：${sc?.title || ''}`, `话题：${(sc?.hashtags || []).join(' ')}`, '', ...(sc?.lines || []).filter((l) => l.text).map((l) => `[${l.start.toFixed(1)}s] ${l.text}`), '', '发布提示：请在抖音发布页「高级设置」里勾选「内容由 AI 生成」声明。'].join('\n');
        await S.putBuffer(`${base}/口播稿.txt`, Buffer.from(scriptTxt));
        const { extractFrame } = await import('@lj/media');
        await S.putFile(`${base}/封面.jpg`, await extractFrame(out, Math.min(1, total / 2), join(dir, 'cover.jpg'), { width: 720 }));
        S.db.run('UPDATE renders SET status=?, video_key=?, srt_key=?, script_key=?, cover_key=?, duration=?, aigc=?, updated_at=? WHERE id=?', 'succeeded', `${base}/成片.mp4`, `${base}/字幕.srt`, `${base}/口播稿.txt`, `${base}/封面.jpg`, total, aigc, now(), rid);
        const keepDays = S.cfg.retentionDays || 15;
        S.updateProject(p.id, { stage: 'export', state: 'done', finished_at: now(), expires_at: now() + keepDays * 86400e3, reminded_at: null });
        S.notify(p.account_id, { projectId: p.id, kind: 'done', title: `成片 v${version} 已就绪`, body: `时长 ${total.toFixed(1)} 秒，可以预览、下载，自己去抖音发布。` });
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
