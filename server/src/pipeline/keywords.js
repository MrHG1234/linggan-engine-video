// 关键词规划：AI 生成 3 个搜索词；自然流硬校验「2 个泛化 + 1 个精准」（DECISIONS D09）。
import { now } from '../db/index.js';
import { goalOf, parseLikeThreshold } from '@lj/shared';

export function normalizeKeywordPlan(data) {
  const routes = Array.isArray(data?.routes) ? data.routes : [];
  const kws = [];
  for (const r of routes) for (const k of Array.isArray(r.keywords) ? r.keywords : []) {
    const text = String(typeof k === 'string' ? k : k?.text || '').trim().replace(/\s+/g, ' ');
    const kind = (typeof k === 'object' && k?.kind === 'broad') ? 'broad' : 'precise';
    if (text && !kws.some((x) => x.text === text)) kws.push({ text, kind, intent: r.intent || '', note: r.note || '' });
  }
  return { routes, keywords: kws.slice(0, 3) };
}

/** 检查是否满足目标规则；返回问题描述（空数组 = 满足） */
export function checkKeywordRule(keywords, goal) {
  const problems = [];
  if (keywords.length !== 3) problems.push(`需要恰好 3 个词，现在是 ${keywords.length} 个`);
  const broad = keywords.filter((k) => k.kind === 'broad').length;
  if (goalOf(goal).key === '自然流') { if (broad !== 2) problems.push(`自然流需要 2 个泛化词 + 1 个精准词，现在泛化词 ${broad} 个`); }
  else if (broad < 1) problems.push('至少需要 1 个品类泛化词');
  return problems;
}

/** 兜底修正：按词长（短的更泛）重排 kind，保证规则成立 */
export function enforceKeywordRule(keywords, goal) {
  const natural = goalOf(goal).key === '自然流';
  const ks = keywords.slice(0, 3);
  const byLen = [...ks].sort((a, b) => a.text.length - b.text.length);
  const broadN = natural ? 2 : Math.max(1, ks.filter((k) => k.kind === 'broad').length);
  const broadSet = new Set(byLen.slice(0, broadN).map((k) => k.text));
  return ks.map((k) => ({ ...k, kind: broadSet.has(k.text) ? 'broad' : 'precise' }));
}

export function recentKeywords(db, accountId, days = 3) {
  return db.all('SELECT keyword FROM keyword_memory WHERE account_id=? AND created_at>?', accountId, now() - days * 86400e3).map((r) => r.keyword);
}
export function rememberKeywords(db, accountId, kws) {
  for (const k of kws) db.run('INSERT OR REPLACE INTO keyword_memory(account_id,keyword,created_at) VALUES(?,?,?)', accountId, k, now());
}

export function planKeywordsHandler(S) {
  return {
    concurrency: 4,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const exclude = recentKeywords(S.db, p.account_id).slice(0, 20);
      ctx.progress(0.2, '正在为你找爆款');
      // @ 了产品 → 按产品找；没 @ → 按注册行业 + 「说说你卖什么」找（关键词对客户不可见）
      const prod = p.product?.name ? `产品：${p.product.name}${p.product.sellingPoints ? `（${p.product.sellingPoints}）` : ''}` : '';
      const brief = [prod, p.brief, prod ? '' : p.settings.about].filter(Boolean).join('；');
      const params = { industry: p.industry, goal: p.goal, brief, excludeKeywords: exclude, likeThreshold: parseLikeThreshold(p.brief) };
      let plan = normalizeKeywordPlan(await S.llm(ctx, 'keywords', params, { model: S.cfg.llm.models.keyword }));
      let problems = checkKeywordRule(plan.keywords, p.goal);
      if (problems.length) {
        ctx.warn(`关键词不符合规则（${problems.join('；')}），让 AI 重新规划一次`);
        plan = normalizeKeywordPlan(await S.llm(ctx, 'keywords', { ...params, __user: `${PROMPT_USER(params)}\n\n【上一次的问题】${problems.join('；')}。请严格按规则重新给出 3 个词。` }, { model: S.cfg.llm.models.keyword }));
        problems = checkKeywordRule(plan.keywords, p.goal);
      }
      if (problems.length || plan.keywords.length < 3) {
        if (plan.keywords.length < 3) throw new Error('AI 没有给出足够的关键词，请重试或手动填写');
        plan.keywords = enforceKeywordRule(plan.keywords, p.goal);
        ctx.warn('已按规则自动修正关键词类型（泛化/精准）');
      }
      S.updateProject(p.id, { keywords: plan.keywords, keyword_routes: plan.routes, stage: 'keywords' });
      ctx.log(`搜索词：${plan.keywords.map((k) => `${k.text}（${k.kind === 'broad' ? '泛化' : '精准'}）`).join('、')}`);
      return { keywords: plan.keywords };
    },
  };
}
const PROMPT_USER = (p) => [`行业：${p.industry || '未设置'}`, `流量目标：${p.goal}`, p.brief ? `补充需求：${p.brief}` : ''].filter(Boolean).join('\n');
