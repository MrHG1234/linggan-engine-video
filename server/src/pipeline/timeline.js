// 口播长度适配（2026-12-17，整条时间线；方案：docs/短视频版-20261217-口播稿长度适配-实施方案-Claude.md）
//   - 客户 @文案 的稿子原样念、按句连续排、原速配音（不加速）；
//   - 过长：原片全长照常替换，多出来的从最后一段尾帧续拍（segments.kind='tail'）；
//   - 过短：看原视频时按句截取原片前段，只做这一段；
//   - 用客户稿子的作品，字幕和花字交给视频模型按原片样式画（textMode='model'）。
import { id as newId, now, j } from '../db/index.js';
import { voiceoverOf } from './video-type.js';
import { TIMING, splitScript, estimateSec, placeLines, planTimeline, tailChunks, speechCutPoint } from '@lj/shared';

/** 客户在一句话里 @ 的口播稿（第一篇；本账号、没删的）；没有返回 null */
export function customScriptOf(S, p) {
  const m = (p.mentions?.scripts || [])[0];
  if (!m) return null;
  const row = S.db.get('SELECT id, name, text FROM script_lib WHERE id=? AND account_id=? AND deleted_at IS NULL', m.id, p.account_id);
  return row && String(row.text || '').trim() ? row : null;
}

/** 字幕和花字由谁画：项目设置 > 用客户稿子的作品默认交给视频模型 > 全局 TEXT_RENDER_MODE */
export function textModeOf(S, p) {
  const t = p?.settings?.textMode;
  if (t === 'model' || t === 'overlay' || t === 'plan') return t; // plan：生成无字版、系统照原片加字（D98）
  if (p && (p.storyboard?.timeline?.custom || customScriptOf(S, p))) return 'model';
  return S.cfg.textRenderMode;
}

/**
 * 口播由视频模型直接说（2026-12-18 用户定）：用客户自己口播稿的作品，每段把这段要说的话写进提示词，
 * 视频模型照原片的人开口说（声音默认照原片；客户选了配音就拿配音当音色参考 @音频1），不再配音 + 对口型，
 * 合成时直接用每段视频自带的声音。项目 settings.speechMode='tts' 可退回老做法（配音 + 对口型）。
 */
export function speechByModel(S, p) {
  if (p?.settings?.speechMode === 'tts') return false;
  if (p?.storyboard?.timeline?.custom || customScriptOf(S, p)) return true;
  // 2026-12-19 D95：AI 改写的口播（带货口播换产品）也让人物照原片开口说，不再默认女声配音 + 对口型
  if (S?.cfg?.video?.speechAi === false) return false;
  return talkingHead(p?.storyboard);
}

/** 原片是不是「有人出镜说话」：有口播，且一半以上的时长画面里能看到人脸（只有旁白、人不出镜的照旧配音） */
export function talkingHead(sb) {
  if (!sb?.narration?.present) return false;
  const shots = sb.shots || [];
  const dur = (x) => Math.max(0, Number(x.end) - Number(x.start)) || Number(x.duration) || 0;
  const total = shots.reduce((a, x) => a + dur(x), 0);
  if (!(total > 0)) return false;
  const face = shots.filter((x) => x.vision?.faceVisible === true || /口播/.test(String(x.vision?.shotType || ''))).reduce((a, x) => a + dur(x), 0);
  return face / total >= 0.5;
}

/** 人物不开口的作品：声音走系统配音，画面仍然照原片的人生成 */
export const voiceoverWork = (S, p) => speechByModel(S, p) && voiceoverOf(p?.storyboard, p?.settings, S?.cfg);

/**
 * 画外旁白按镜头分段（D107）：一段只有一个镜头，模型只做一件事，换得最准；没换好也只重做这几秒。
 * 太短的镜头（< minSec）和后面的并在一起；太长的平均拆开。叠化处的参考画面只取没混在一起的部分（refStart / refEnd），
 * 叠化由合成时重新做（见 dissolveSeams）。
 */
export function planShotChunks(shots = [], total = 0, { minSec = 2.5, maxSec = 15 } = {}) {
  const list = [...(shots || [])].filter((x) => x.end - x.start > 0.01).sort((a, b) => a.start - b.start);
  const out = [];
  let cur = null;
  for (const s of list) {
    if (cur && (cur.end - cur.start >= minSec || s.end - cur.start > maxSec)) { out.push(cur); cur = null; }
    if (cur) { cur.end = s.end; cur.shotIndexes.push(s.index); } else cur = { start: s.start, end: s.end, shotIndexes: [s.index] };
  }
  if (cur) {
    const last = out.at(-1);
    if (last && cur.end - cur.start < minSec && cur.end - last.start <= maxSec) { last.end = cur.end; last.shotIndexes.push(...cur.shotIndexes); } else out.push(cur);
  }
  if (out.length && total > 0) out.at(-1).end = Math.max(out.at(-1).end, total);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const cut = out.flatMap((x) => {
    const d = x.end - x.start, n = Math.max(1, Math.ceil(d / maxSec - 1e-6));
    return Array.from({ length: n }, (_, i) => ({ ...x, start: r3(x.start + (d / n) * i), end: r3(x.start + (d / n) * (i + 1)) }));
  });
  const fadeAt = (t) => list.find((s) => s.fade && Math.abs(s.start - t) < 0.05)?.fade || null;
  return cut.map((x) => {
    const a = fadeAt(x.start), b = fadeAt(x.end);
    // 叠化的外侧几帧混得很淡，留着；中间六成混得厉害的去掉
    const from = a ? r3(x.start + (a[1] - a[0]) * 0.3) : x.start, to = b ? r3(x.end - (b[1] - b[0]) * 0.3) : x.end;
    const keep = (a || b) && to - from >= 1;
    return { ...x, duration: r3(x.end - x.start), ...(keep ? { refStart: from, refEnd: to } : {}) };
  });
}
/** 相邻两段之间要不要重做叠化：返回每个接缝的秒数（0 = 照原片硬切） */
export function dissolveSeams(sb, segs = []) {
  const shots = sb?.shots || [];
  return segs.slice(1).map((s, i) => {
    if (s.kind === 'tail') return 0;
    const f = shots.find((x) => x.fade && Math.abs(Number(x.start) - Number(s.start)) < 0.05)?.fade;
    if (!f) return 0;
    const d = (x) => Number(x.end) - Number(x.start);
    return Math.round(Math.max(0.2, Math.min(0.5, (f[1] - f[0]) * 0.5, d(segs[i]) / 3, d(s) / 3)) * 100) / 100;
  });
}
/** 这一段要生成多长：自己的时长 + 两头叠化各多出来的一半 */
export function shotGenSec(sb, segs = [], seg) {
  const i = segs.findIndex((x) => x.id === seg.id), k = dissolveSeams(sb, segs);
  return Math.round((Number(seg.end) - Number(seg.start) + (k[i - 1] || 0) / 2 + (k[i] || 0) / 2) * 1000) / 1000;
}

/** 客户选了配音（@声音 / @人物带出的复刻声音）：拿配音当音色参考；没选就照原视频的声音 */
export const voiceChosen = (p) => !!p?.settings?.voiceId;

/**
 * 这一段要说的句子：按句子开口时间归段（一句话只归一段，不会被两段各说半句）；
 * 最后一段把后面剩下的句子都收下。返回 { text, lines, end }，end = 这些句子按配音估的结束时间。
 */
export function speechLinesOf(lines, seg, { last = false } = {}) {
  const own = (lines || []).filter((l) => String(l.text || '').trim() && l.start >= seg.start - 0.05 && (last || l.start < seg.end - 0.05));
  return { lines: own, text: own.map((l) => String(l.text).trim()).join(''), end: own.length ? Math.max(...own.map((l) => Number(l.end) || 0)) : seg.end };
}

/**
 * 口播作品的分句（2026-12-18）：配音排好时间后一次算定「每段说哪几句」，之后生成 / 重做都只读这份，不再每次现算。
 * 归段规则同 speechLinesOf：按开口时间，落在哪段就归哪段；最后一段收下剩下的。返回 { 段号: [句子下标] }。
 */
export function planSpeech(lines, segs) {
  const order = [...(segs || [])].sort((a, b) => a.idx - b.idx);
  const by = Object.fromEntries(order.map((s) => [s.idx, []]));
  if (!order.length) return by;
  (lines || []).forEach((l, i) => {
    if (!String(l?.text || '').trim()) return;
    // AI 改写的句子和原片的句子一一对应：按原句开口的时间归段（新句子说得长、往后顺延了也还归原来那段）；客户的稿子没有原句，按排好的时间
    const t = Number(l.origStart ?? l.start);
    const s = order.find((x) => t < Number(x.end) - 0.05) || order.at(-1);
    by[s.idx].push(i);
  });
  return by;
}

/** 分句检查：每句（有字的）必须正好归到一段——有重复、有遗漏都不能开始生成。返回问题列表（空 = 没问题） */
export function checkSpeechPlan(by, lines) {
  const seen = new Map();
  for (const [idx, list] of Object.entries(by || {})) for (const i of list) seen.set(i, [...(seen.get(i) || []), Number(idx)]);
  const problems = [];
  (lines || []).forEach((l, i) => {
    if (!String(l?.text || '').trim()) return;
    const at = seen.get(i) || [];
    if (!at.length) problems.push(`第 ${i + 1} 句「${String(l.text).slice(0, 12)}」没分到任何一段`);
    else if (at.length > 1) problems.push(`第 ${i + 1} 句「${String(l.text).slice(0, 12)}」被第 ${at.map((x) => x + 1).join('、')} 段重复说`);
  });
  for (const i of seen.keys()) if (!String(lines?.[i]?.text || '').trim()) problems.push(`分句里有不存在的第 ${i + 1} 句`);
  return problems;
}

/** 分句用的指纹：句子内容或时间变了（改了文案 / 重新配音）就要重新分 */
export const speechPlanHash = (lines) => (lines || []).map((l) => `${String(l?.text || '').trim()}@${Number(l?.start || 0).toFixed(2)}@${l?.origStart ?? ''}`).join('|');

/** 原片第一句开口的时间（没有口播从 0.5 秒开始） */
export const firstSpeechAt = (sentences) => {
  const s = (sentences || []).find((x) => String(x?.text || '').trim());
  return s ? Math.max(0, Number(s.start) || 0) : 0.5;
};

/**
 * 看原视频时的计划（按 5 字/秒估）：只对客户自己的稿子做；AI 改写的照旧按原片。
 * @returns {object|null} storyboard.timeline
 */
export function analysisTimeline(S, p, { total, sentences, shots }) {
  const cs = customScriptOf(S, p);
  if (!cs) return null;
  const lines = splitScript(cs.text);
  const s0 = firstSpeechAt(sentences);
  const est = estimateSec(lines);
  const plan = planTimeline({ total, speechEnd: s0 + est, sentences, shots, allowCut: true, margin: TIMING.cutMargin });
  // 人物开口说的作品（客户稿子都是）：截在句子之间的停顿上（D95；原来的截法可能截在镜头切换处、半句话中间）
  if (plan.mode === 'cut' && speechByModel(S, p)) {
    const c = speechCutPoint(sentences, s0 + est, { total });
    if (c != null) { plan.cutAt = c; plan.cutBy = 'sentence'; }
  }
  return { custom: true, scriptId: cs.id, chars: lines.join('').length, lines: lines.length, s0, estSec: est, basis: 'estimate', ...plan };
}

/** 这条作品能用的原片长度：截短了（口播稿短 / 变装衣服不够）就是截点，否则原片全长 */
export const baseLen = (sb) => Number(sb?.timeline?.cutAt) || Number(sb?.outfitTrim?.cutAt) || Number(sb?.source?.durationSec) || 0;

/** 成片总长：配音好了以后按真实时长算；没有就是原片能用的长度 */
export function outLenOf(sb) {
  const f = sb?.timeline?.final;
  return f?.outLen > 0 ? f.outLen : baseLen(sb);
}

/**
 * 配音好了以后：按真实时长原速重排每句的位置（不加速），再定成片多长、片尾要不要续拍。
 * 写回 scripts.lines[].start/end、scripts.voice.lines[].start、storyboard.timeline.final；需要续拍时建 / 补片尾段。
 * @returns {{ speechEnd:number, outLen:number, tailSec:number }|null}
 */
export function applyVoiceTimeline(S, pid) {
  const p = S.project(pid);
  const sb = p.storyboard;
  if (!sb) return null;
  const sc = S.db.get('SELECT * FROM scripts WHERE project_id=? ORDER BY version DESC LIMIT 1', pid);
  if (!sc) return null;
  const lines = j(sc.lines, []);
  const voice = j(sc.voice, null);
  const vl = voice?.lines || [];
  const custom = !!sb.timeline?.custom;
  const items = [];
  for (const l of lines) {
    if (!String(l.text || '').trim()) continue;
    const v = vl.find((x) => x.index === l.index);
    if (!v) return null; // 还没配完
    // 第一次排时记下原片这句开口的时间（AI 改写的句子保留原片节奏；客户的稿子没有对应原句）
    if (l.origStart === undefined) l.origStart = l.custom ? null : l.start;
    items.push({ index: l.index, dur: v.duration, origStart: l.origStart });
  }
  if (!items.length) return null;
  const s0 = custom ? (sb.timeline?.s0 ?? firstSpeechAt(sb.transcript?.sentences)) : (items[0].origStart ?? 0);
  const placed = placeLines(items, { s0, gap: TIMING.gap });
  for (const x of placed.lines) {
    const l = lines.find((y) => y.index === x.index); l.start = x.start; l.end = x.end;
    const v = vl.find((y) => y.index === x.index); v.start = x.start;
  }
  S.db.run('UPDATE scripts SET lines=?, voice=? WHERE id=?', lines, { ...voice, lines: vl }, sc.id);

  const base = baseLen(sb);
  const need = Math.round((placed.speechEnd + TIMING.tail) * 1000) / 1000;
  // 人物开口说、截过短的作品（D95）：多出来一点点由最后一段多生成，不续拍
  const over = sb.timeline?.cutBy === 'sentence' ? TIMING.speechOver + TIMING.tail : 0; // 截短时最多比估算短 speechOver 秒
  // 原片结尾之前就开口的句子归最后一段，那一段会多生成到这句说完（最多多 10 秒）；续拍只补这之后的部分
  // （12-20 线上：4 句都在原片结尾前开口，最后一段已经说完了，又续拍了 7 秒没话说的画面）
  const lastCopyEnd = Math.max(base, ...placed.lines.filter((x) => x.start < base - 1e-6).map((x) => Number(x.end) || 0));
  const coveredTo = Math.min(lastCopyEnd, base + TIMING.copyExtendMax);
  const wantTail = need > coveredTo + TIMING.keepTol + over ? Math.round((need - coveredTo) * 1000) / 1000 : 0;
  // 片尾续拍最多 tailMaxSec（默认 60 秒）：再长越接越走样，超出的部分不生成（界面提示删短稿子或换更长的对标）
  const tailSec = Math.min(wantTail, TIMING.tailMaxSec);
  // 客户的稿子说完就收（截短的作品可能多留了余量）；AI 改写的保留原片结尾
  const outLen = tailSec ? base + tailSec : custom ? Math.min(base, Math.max(need, 1)) : base;
  const final = { speechEnd: placed.speechEnd, need, base, tailSec, outLen, overSec: Math.round((wantTail - tailSec) * 1000) / 1000, at: now() };
  S.updateProject(pid, { storyboard: { ...sb, timeline: { ...(sb.timeline || {}), final } } });
  ensureTailSegments(S, pid, tailSec, base);
  return final;
}

/**
 * 片尾续拍段：还没开始做的整组重建；已经开始做了，不够就往后补一截，多了合成时剪掉。
 */
export function ensureTailSegments(S, pid, tailSec, base) {
  const rows = S.db.all("SELECT id, idx, start, end, status, chosen_candidate_id c FROM segments WHERE project_id=? AND kind='tail' ORDER BY idx", pid);
  const started = rows.some((r) => r.c || !['pending', 'failed'].includes(r.status));
  const last = S.db.get("SELECT idx, has_face, end FROM segments WHERE project_id=? AND kind!='tail' ORDER BY idx DESC LIMIT 1", pid);
  if (!last) return;
  let from = base;
  if (!started) {
    for (const r of rows) S.db.run('DELETE FROM segments WHERE id=?', r.id);
  } else {
    const covered = rows.reduce((a, r) => a + (r.end - r.start), 0);
    if (tailSec <= covered + 0.3) return;
    tailSec -= covered; from = rows[rows.length - 1].end;
  }
  let idx = started ? rows[rows.length - 1].idx + 1 : last.idx + 1;
  for (const c of tailChunks(tailSec)) {
    const start = Math.round(from * 1000) / 1000, end = Math.round((from + c.keep) * 1000) / 1000;
    S.db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,shot_indexes,clip_key,masked_keys,has_face,part,purpose,status,updated_at,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'tail')",
      newId('seg'), pid, idx++, start, end, c.keep, [], null, {}, last.has_face, '片尾续拍', '口播比原片长，从上一段的尾帧往后续拍', 'pending', now());
    from = end;
  }
  const p = S.project(pid);
  S.emit(p.account_id, { type: 'project', projectId: pid, fields: ['segments'] });
}

/** 片尾续拍一截提交给引擎的秒数（整数，不少于引擎最短时长） */
export const tailGenSec = (seg) => Math.max(TIMING.chunkMin, Math.ceil((Number(seg.duration) || 0) - 1e-9));
