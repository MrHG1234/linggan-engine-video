// 口播改编（替换逻辑）：几乎一比一保留原口播结构与节奏，逐句换成客户的产品和说法；代码层检查：句数对齐、照搬原话检测（原创红线）、禁用词、时长、福格覆盖。
import { id as newId, now, j } from '../db/index.js';
import { similarity, longestCommonSubstring, zhLength, ERR } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';

export const ORIGINALITY = { maxSimilarity: 0.55, maxCommonRun: 8, charsPerSec: 4.5, lengthTolerance: 1.35 };

/** 检查改编结果，返回问题列表（每条带 index） */
export async function checkScript(lines, sentences, moderation, { tabooWords = [] } = {}) {
  const problems = [];
  if (lines.length !== sentences.length) problems.push({ index: -1, kind: 'count', text: `句数不一致：原口播 ${sentences.length} 句，改编 ${lines.length} 句` });
  for (let i = 0; i < Math.min(lines.length, sentences.length); i++) {
    const o = sentences[i].text || '', t = lines[i].text || '';
    if (!o && !t) continue;
    if (o && !t) { problems.push({ index: i, kind: 'empty', text: `第 ${i + 1} 句为空` }); continue; }
    const sim = similarity(o, t), run = longestCommonSubstring(o, t);
    if (o && (sim > ORIGINALITY.maxSimilarity || run >= ORIGINALITY.maxCommonRun)) problems.push({ index: i, kind: 'originality', text: `第 ${i + 1} 句与原句太像（相似度 ${Math.round(sim * 100)}%，连续相同 ${run} 字），请换成你自己的说法（替换不是照搬原话）` });
    const dur = sentences[i].end - sentences[i].start;
    const maxLen = Math.ceil(Math.max(1, dur) * ORIGINALITY.charsPerSec * ORIGINALITY.lengthTolerance) + 2;
    if (zhLength(t) > maxLen) problems.push({ index: i, kind: 'length', text: `第 ${i + 1} 句太长（${zhLength(t)} 字，这句只有 ${dur.toFixed(1)} 秒，建议不超过 ${maxLen} 字）` });
    const m = await moderation.checkText(t, { extra: tabooWords });
    if (!m.pass) problems.push({ index: i, kind: 'taboo', text: `第 ${i + 1} 句含禁用/敏感词：${[...m.adLaw, ...m.sensitive].join('、')}` });
  }
  return problems;
}

export function normalizeLines(data, sentences) {
  const raw = Array.isArray(data?.lines) ? data.lines : [];
  return sentences.map((s, i) => {
    const l = raw.find((x) => Number(x.index) === i) || raw[i] || {};
    return { index: i, start: s.start, end: s.end, original: s.text || '', text: String(l.text ?? '').trim(), role: l.role || '' };
  });
}

export function scriptHandler(S) {
  return {
    concurrency: 3,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const sentences = p.storyboard?.transcript?.sentences;
      if (!sentences) throw new NonRetryableError(ERR.BAD_INPUT, '原视频还没看完');
      const acc = S.db.get('SELECT settings FROM accounts WHERE id=?', p.account_id);
      const tabooWords = j(acc?.settings, {})?.tabooWords || [];
      if (!sentences.length) {
        const sid = newId('scr');
        S.db.run('INSERT INTO scripts(id,project_id,version,lines,title,hashtags,fogg,checks,created_at) VALUES(?,?,?,?,?,?,?,?,?)', sid, p.id, 1, [], '', [], null, { note: '原视频没有口播，成片保持无口播（只配背景音乐）' }, now());
        return { scriptId: sid, lines: 0 };
      }
      let retryNote = '', data, lines, problems = [];
      for (let attempt = 0; attempt < 3; attempt++) {
        ctx.progress(0.2 + attempt * 0.25, attempt ? `口播有 ${problems.length} 处问题，AI 正在修改（第 ${attempt + 1} 版）` : 'AI 正在逐句改编口播');
        // @文案 / @场景 的正文带进提示词（决定 3：用客户自己的稿子和场景）
        const extra = [];
        for (const x of p.mentions?.scripts || []) {
          const row = S.db.get('SELECT name, text FROM script_lib WHERE id=? AND account_id=? AND deleted_at IS NULL', x.id, p.account_id);
          if (row) extra.push(`客户自己的文案《${row.name}》：${String(row.text).slice(0, 400)}（意思照这个说，句子仍按原片节奏改）`);
        }
        for (const x of p.mentions?.scenes || []) {
          const as = S.db.get('SELECT name, meta FROM assets WHERE id=? AND account_id=?', x.id, p.account_id);
          const d = j(as?.meta, {}).desc;
          if (as) extra.push(d ? `客户选的场景：${d}` : '客户选了一张场景图（还没认出来，按图里的环境来）');
        }
        const briefWithMaterials = [p.brief, ...extra].filter(Boolean).join('\n');
        data = await S.llm(ctx, 'script', { industry: p.industry, goal: p.goal, brief: briefWithMaterials, productName: p.product?.name || '产品', sellingPoints: p.product?.sellingPoints, immutable: p.product?.immutable, sentences, analysis: p.storyboard.analysis, tabooWords, retryNote }, { model: S.cfg.llm.models.script, meta: { productName: p.product?.name }, label: '改写文案' });
        lines = normalizeLines(data, sentences);
        problems = await checkScript(lines, sentences, S.providers.moderation, { tabooWords });
        if ((data?.fogg?.covered ?? 2) < 2) problems.push({ index: -1, kind: 'fogg', text: '福格模型只覆盖了 1 个维度，请至少覆盖动机/能力/提示中的 2 个' });
        if (!problems.length) break;
        retryNote = problems.map((x) => x.text).join('\n');
        ctx.warn(`口播检查未通过：${problems.map((x) => x.text).join('；')}`);
      }
      const version = (S.db.get('SELECT MAX(version) v FROM scripts WHERE project_id=?', p.id)?.v || 0) + 1;
      const sid = newId('scr');
      S.db.run('INSERT INTO scripts(id,project_id,version,lines,title,hashtags,fogg,checks,created_at) VALUES(?,?,?,?,?,?,?,?,?)', sid, p.id, version, lines, data?.title || '', data?.hashtags || [], data?.fogg || null, { problems, cta: data?.cta || '' }, now());
      S.emit(p.account_id, { type: 'script', projectId: p.id });
      if (!ctx.job.parent_id) S.notify(p.account_id, { projectId: p.id, kind: 'info', title: '文案改好了', body: problems.length ? `有 ${problems.length} 处建议你看一下。可以逐句修改，或整段重写；配音会自动跟上。` : '可以逐句修改，或整段重写；配音会自动跟上。' });
      ctx.progress(1, problems.length ? `口播已生成（${problems.length} 处需要你看一下）` : '口播已生成并通过检查');
      return { scriptId: sid, problems: problems.length };
    },
  };
}

export function latestScript(S, projectId) {
  const r = S.db.get('SELECT * FROM scripts WHERE project_id=? ORDER BY version DESC LIMIT 1', projectId);
  return r && { ...r, lines: j(r.lines, []), hashtags: j(r.hashtags, []), fogg: j(r.fogg), checks: j(r.checks, {}), voice: j(r.voice) };
}
