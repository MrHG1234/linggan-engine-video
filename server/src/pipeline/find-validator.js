// AI 动作校验器：代码对 AI 的每个动作做白名单、参数、重复、预算校验；被拒的不执行，原因回传给 AI（补充要求）。
export const FIND_BUDGET = {
  hardMinutes: Number(process.env.FIND_BUDGET_HARD_MIN || 8), softMinutes: Number(process.env.FIND_BUDGET_SOFT_MIN || 6),
  maxRounds: 30, maxActions: 40, maxKeywords: 8, maxPagePerKeyword: 4, maxOpenDetail: 12, maxReadComments: 6, maxNoProgress: 5,
};
export const CORE_ACTIONS = ['search', 'next_page', 'open_detail', 'read_comments', 'finish'];
export const EXT_ACTIONS = ['sort', 'filter_time', 'filter_duration', 'feedback_user'];
const ENUMS = { sort: ['most_liked', 'latest', 'general'], filter_time: ['half_year', 'week', 'day', 'all'], filter_duration: ['under_1m', '1m_5m', 'all'] };

/**
 * @param {object} a AI 输出的动作
 * @param {object} st 当前状态 { usedKeywords, candidates, page, opened:Set, commented:Set, actions, rounds, startedAt, lastAction }
 * @returns {{ok:true, action:object} | {ok:false, reason:string, fatal?:boolean}}
 */
export function validateAction(a, st, budget = FIND_BUDGET, nowMs = Date.now()) {
  if (!a || typeof a !== 'object') return { ok: false, reason: '输出不是 JSON 动作对象' };
  const act = String(a.action || '').trim();
  if (![...CORE_ACTIONS, ...EXT_ACTIONS].includes(act)) return { ok: false, reason: `不认识的动作「${act || '空'}」，只能用：${[...CORE_ACTIONS, ...EXT_ACTIONS].join('/')}` };
  const elapsedMin = (nowMs - (st.startedAt || nowMs)) / 60000;
  if (act !== 'finish' && act !== 'feedback_user') {
    if (st.actions >= budget.maxActions) return { ok: false, reason: '浏览器动作次数已用完，请用已有候选 finish', fatal: true };
    if (elapsedMin >= budget.hardMinutes) return { ok: false, reason: '已到时长上限，请立即 finish', fatal: true };
  }
  const has = (id) => st.candidates.some((c) => String(c.id) === String(id));
  switch (act) {
    case 'search': {
      const kw = String(a.keyword || '').trim();
      if (!kw) return { ok: false, reason: 'search 缺少 keyword' };
      if (kw.length > 30) return { ok: false, reason: '关键词太长，抖音用户一般搜 2~8 个字' };
      if (st.usedKeywords.includes(kw)) return { ok: false, reason: `关键词「${kw}」已经搜过了，请换一个新词，或对当前结果 next_page` };
      if (st.usedKeywords.length >= budget.maxKeywords) return { ok: false, reason: '关键词数量已到上限，请翻页、打开详情或 finish' };
      return { ok: true, action: { action: 'search', keyword: kw } };
    }
    case 'next_page':
      if (!st.usedKeywords.length) return { ok: false, reason: '还没有搜索，不能翻页' };
      if (st.page >= budget.maxPagePerKeyword) return { ok: false, reason: '当前关键词翻页已达上限，请换一个新关键词' };
      if (st.lastAction === 'next_page' && st.lastGained === 0) return { ok: false, reason: '上次翻页没有新结果（可能到底了），请换词或打开详情' };
      return { ok: true, action: { action: 'next_page' } };
    case 'open_detail': {
      const id = String(a.id || a.link || '').match(/\d{8,}/)?.[0] || String(a.id || '');
      if (!id) return { ok: false, reason: 'open_detail 缺少 id' };
      if (!has(id)) return { ok: false, reason: `id ${id} 不在已发现的候选里，请从候选清单中选` };
      if (st.opened.has(id)) return { ok: false, reason: '这条已经打开过详情了，请看其他候选或换动作' };
      if (st.opened.size >= budget.maxOpenDetail) return { ok: false, reason: '打开详情次数已达上限，请 finish' };
      return { ok: true, action: { action: 'open_detail', id } };
    }
    case 'read_comments': {
      const id = String(a.id || a.link || '').match(/\d{8,}/)?.[0] || String(a.id || '');
      if (!has(id)) return { ok: false, reason: `id ${id} 不在已发现的候选里` };
      if (st.commented.has(id)) return { ok: false, reason: '这条的评论已经读过了' };
      if (st.commented.size >= budget.maxReadComments) return { ok: false, reason: '读评论次数已达上限' };
      return { ok: true, action: { action: 'read_comments', id } };
    }
    case 'sort': case 'filter_time': case 'filter_duration': {
      const v = String(a.mode || a.range || '').trim();
      if (!st.usedKeywords.length) return { ok: false, reason: '请先 search 再切换排序/筛选' };
      if (!ENUMS[act].includes(v)) return { ok: false, reason: `${act} 的取值只能是 ${ENUMS[act].join('/')}` };
      if (st.applied?.[`${act}:${v}`] === st.usedKeywords.length) return { ok: false, reason: '当前关键词已经应用过这个排序/筛选了' };
      return { ok: true, action: act === 'sort' ? { action: act, mode: v } : { action: act, range: v } };
    }
    case 'feedback_user':
      if (st.candidates.length >= 3) return { ok: false, reason: '已有足够候选，不需要打扰用户，请直接 finish' };
      return { ok: true, action: { action: 'feedback_user', message: String(a.message || ''), options: Array.isArray(a.options) ? a.options.slice(0, 4) : [] } };
    case 'finish': {
      const picks = (Array.isArray(a.picks) ? a.picks : []).map((p) => ({ id: String(p.id || p.link || '').match(/\d{8,}/)?.[0] || String(p.id || ''), reason: String(p.reason || '') })).filter((p) => has(p.id));
      if (!picks.length && st.candidates.length) return { ok: false, reason: 'finish 的 picks 必须是候选清单里的 id' };
      return { ok: true, action: { action: 'finish', picks: picks.slice(0, 3) } };
    }
  }
  return { ok: false, reason: '未知错误' };
}
