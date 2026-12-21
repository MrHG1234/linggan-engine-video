// 找对标：AI 决策（服务端）+ 代码执行（客户端）+ 动作校验 + 预算 + 风控交互 + 两轮评审 + 记住找过的对标（批内同一条视频只算一次）。
// 「好不好替换」只看抖音数据（赞评藏、时长）和标题等文字：代码兜底分 + 精评给出的 replicability（老板 2026-12-08 拍板 P1：不再让 AI 看封面打分）。
// 找完不自动选：必须客户确认要做哪条（老板决策）。
// 对应灵感引擎 runFindAgentLoop / reviewNotesWithAI / rememberFoundBenchmarks。
import { id as newId, now, j } from '../db/index.js';
import { PROMPTS } from '../prompts/index.js';
import { validateAction, FIND_BUDGET } from './find-validator.js';
import { rememberKeywords } from './keywords.js';
import { AppError, ERR, ERROR_TEXT, parseLikeThreshold } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';

const MEMORY_DAYS = 7;
export const FIND_TARGET = 5; // 补充说明 2：找 5 条，找到一条先显示一条
export const SWAP_MIN = 0.4; // 太难替换的直接过滤掉，不给客户看
export const easyLabel = (s) => (s >= 0.6 ? '好上手' : '稍复杂');

function initState() {
  return { usedKeywords: [], candidates: [], page: 0, opened: [], commented: [], actions: 0, rounds: 0, startedAt: now(), lastAction: '', lastGained: 0, hint: '', noProgress: 0, applied: {}, sorted: false, commentReads: 0, finalPicks: null, stoppedBy: null, feedback: null, log: [] };
}

export function memoryIds(db, accountId, kind, days = MEMORY_DAYS) {
  return new Set(db.all('SELECT item_id FROM benchmark_memory WHERE account_id=? AND kind=? AND created_at>?', accountId, kind, now() - days * 86400e3).map((r) => r.item_id));
}

/** 合并新条目：去重、过滤图文、过滤 7 天内生成过的对标 */
export function mergeItems(st, items, avoid) {
  let gained = 0;
  for (const it of items || []) {
    if (!it?.id || it.type === 'image') continue;
    if (avoid.has(String(it.id))) continue;
    const ex = st.candidates.find((c) => c.id === it.id);
    if (ex) { Object.assign(ex, it); continue; }
    st.candidates.push(it);
    gained++;
  }
  return gained;
}

const queue_patch = (ctx, patch) => ctx.queue.patchPayload(ctx.job.id, patch);

export function findHandler(S) {
  const { db, bridge } = S;
  return {
    concurrency: 4,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const acc = p.account_id;
      const platform = p.platform || 'douyin';
      const st = { ...initState(), ...(ctx.getStep('loop') || {}) };
      const opened = new Set(st.opened), commented = new Set(st.commented);
      const avoid = memoryIds(db, acc, 'generated');
      const save = () => { st.opened = [...opened]; st.commented = [...commented]; ctx.setStep('loop', st); };
      const keywords = (p.keywords || []).map((k) => k.text || k);
      const prog = (text, extra = {}) => {
        if (S.project(p.id).state !== 'finding') return; // 客户已经点了「用这条做」：进度由 /use 收尾，这里不再覆盖
        const found = db.get("SELECT COUNT(*) n FROM benchmarks WHERE project_id=? AND status IN ('found','candidate')", p.id).n;
        // 客户只看到「正在为你找爆款 3/5」（不透露在搜什么词、怎么找）；细节进内部日志
        const shown = `正在为你找爆款 ${Math.min(found, FIND_TARGET)}/${FIND_TARGET}`;
        S.setFindProgress(p.id, { status: 'running', text: shown, keyword: st.usedKeywords.at(-1) || '', usedKeywords: st.usedKeywords, seen: st.candidates.length, opened: opened.size, picked: found, target: FIND_TARGET, round: st.rounds, risk: null, jobId: ctx.job.id, ...extra });
        ctx.progress(Math.min(0.7, 0.05 + st.rounds / FIND_BUDGET.maxRounds * 0.65), shown);
      };
      // 客户已经选好、任务停下来：把进度收尾成「已结束」（/use 已经写过一次，这里兜底一次，幂等）
      const finishFindProgress = () => {
        try {
          const n = db.get("SELECT COUNT(*) n FROM benchmarks WHERE project_id=? AND status IN ('found','candidate','selected')", p.id).n;
          S.setFindProgress(p.id, { status: 'done', text: `给你找到 ${n} 条同行爆款，挑一条喜欢的`, picked: n, risk: null });
        } catch (_) {}
      };
      // 抖音 + 红狐主通道：服务端直接调红狐接口（不发给客户端、不用扫码）；指令集和客户端完全一样，下面的循环/去重/评审一行不改
      const viaRedfox = typeof S.useRedfox === 'function' && S.useRedfox(platform);
      const call = viaRedfox
        ? (type, payload) => S.redfox.call(ctx.job.id, type, payload || {})
        : (type, payload, timeoutMs = 180000) => bridge.call(acc, type, { platform, accountId: ctx.payload.platformAccountId || null, ...payload }, { jobId: ctx.job.id, timeoutMs, offlineGraceMs: 30000 });

      // —— 风控 / 客户端问题 → 用户可操作的状态（不静默失败）——
      const handleClientError = (e) => {
        if (e.code === ERR.RISK_CONTROL) {
          const until = e.details?.cooldownUntil || now() + 10 * 60e3;
          save();
          S.setFindProgress(p.id, { status: 'cooldown', text: '抖音让我们歇一会儿', risk: { kind: 'cooldown', reason: e.details?.reasonText || e.message, until, platformAccountId: e.details?.platformAccountId || ctx.payload.platformAccountId || null, found: st.candidates.length } });
          S.notify(acc, { projectId: p.id, kind: 'risk', title: '找对标暂停：抖音让我们歇一会儿', body: `预计 ${new Date(until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 恢复。你可以等待自动继续、换一个抖音号，或先用已找到的 ${st.candidates.length} 条往下走。` });
          ctx.log(`遇到平台限流，进入冷却，预计 ${Math.round((until - now()) / 60000)} 分钟后自动继续`);
          ctx.yield(Math.max(5000, until - now()), '冷却中，到点自动继续');
        }
        if (e.code === ERR.AGENT_OFFLINE) {
          save();
          S.setFindProgress(p.id, { status: 'offline', text: '等待你的电脑客户端上线', risk: { kind: 'offline' } });
          ctx.yield(15000, '等待客户端上线');
        }
        if (e.code === ERR.NEED_VERIFY || e.code === ERR.NO_LOGIN) {
          save();
          // 用户在验证弹窗里选了出路（先用已找到的 / 稍后再试 / 换号）：马上按选择继续
          if (ctx.queue.get(ctx.job.id)?.payload?.riskChoice) ctx.yield(300, '按你的选择继续');
          S.setFindProgress(p.id, { status: 'need_user', text: ERROR_TEXT[e.code], risk: { kind: e.code === ERR.NO_LOGIN ? 'login' : 'verify' } });
          ctx.yield(20000, '等待你完成验证');
        }
        throw e;
      };

      // 用户在冷却卡片上的选择
      if (ctx.payload.riskChoice === 'finishNow') { st.stoppedBy = st.stoppedBy || '用户选择先用已找到的对标'; }
      // 「稍后再试」：停在这里（进度保留），用户回来点「接着找」再继续
      if (ctx.payload.riskChoice === 'later') {
        save();
        S.setFindProgress(p.id, { status: 'later', text: '先歇一会儿，回来点「接着找」就从这里继续', risk: null });
        queue_patch(ctx, { riskChoice: null });
        ctx.waitFor('later');
      }
      if (ctx.payload.riskChoice) S.setFindProgress(p.id, { risk: null, status: 'running' });

      // —— 1. 开始找对标会话（同账号单会话锁 + 浏览器会话常驻）——
      let session;
      if (!st.stoppedBy) {
        try { session = await call('find.begin', { sessionId: ctx.job.id }, 60000); }
        catch (e) { handleClientError(e); }
        if (viaRedfox) ctx.log('找对标走红狐数据（服务端直连，不用客户端扫码登录抖音）');
        prog(`已连接抖音（${session?.nickname || '已登录账号'}），开始找对标`);
      }

      // —— 2. AI 决策循环 ——
      const sys = PROMPTS.findLoop.build({ industry: p.industry, goal: p.goal, brief: p.brief, keywords }).system;
      const budget = FIND_BUDGET;
      while (!st.stoppedBy && !st.finalPicks) {
        ctx.checkCancel();
        if (st.rounds >= budget.maxRounds) { st.stoppedBy = '达到最大轮次'; break; }
        const elapsed = (now() - st.startedAt) / 60000;
        if (elapsed >= budget.hardMinutes) { st.stoppedBy = '达到时长上限'; break; }
        if (st.noProgress >= budget.maxNoProgress) { st.stoppedBy = '连续无进展'; break; }
        st.rounds++;
        const soft = elapsed >= budget.softMinutes ? '\n\n⏱️ 已接近时长上限，请优先用现有候选 finish。' : '';
        const user = PROMPTS.findLoop.state({ candidates: st.candidates, usedKeywords: st.usedKeywords, page: st.page, maxPage: budget.maxPagePerKeyword, roundsLeft: budget.maxRounds - st.rounds, readCount: opened.size, maxRead: budget.maxOpenDetail, hint: st.hint, userReply: ctx.payload.userReply || '', maxKeywords: budget.maxKeywords }) + soft;
        let decision;
        try {
          decision = await S.llm(ctx, 'findLoop', { __system: sys, __user: user, industry: p.industry, goal: p.goal, brief: p.brief, keywords }, { model: S.cfg.llm.models.find, meta: { state: { ...st, candidates: st.candidates.map((c) => ({ ...c, detailRead: opened.has(c.id), commentsRead: commented.has(c.id) })) }, keywords } });
        } catch (e) { ctx.warn(`AI 决策失败：${e.message}`); st.noProgress++; save(); continue; }
        const v = validateAction(decision, { ...st, opened, commented }, budget);
        if (!v.ok) {
          st.hint = v.reason; st.noProgress++;
          ctx.log(`AI 动作被拒绝：${v.reason}`);
          if (v.fatal) st.stoppedBy = v.reason;
          save(); continue;
        }
        const a = v.action;
        st.hint = '';
        if (a.action === 'finish') { st.finalPicks = a.picks; ctx.log(`AI 判定完成，挑出 ${a.picks.length} 条`); save(); break; }
        if (a.action === 'feedback_user') { st.feedback = a; st.stoppedBy = 'AI 需要你确认方向'; save(); break; }
        st.actions++;
        let gained = 0;
        try {
          if (a.action === 'search') {
            prog(`正在搜：${a.keyword}`);
            const r = await call('platform.search', { keyword: a.keyword });
            st.usedKeywords.push(a.keyword); st.page = 0; st.sorted = false;
            gained = mergeItems(st, r.items, avoid);
            ctx.log(`搜索「${a.keyword}」：新增 ${gained} 条视频候选${r.filteredImagePosts ? `（过滤图文 ${r.filteredImagePosts} 条）` : ''}`);
          } else if (a.action === 'next_page') {
            prog(`往下翻看更多：${st.usedKeywords.at(-1)}`);
            const r = await call('platform.nextPage', { keyword: st.usedKeywords.at(-1) || '' });
            st.page++;
            gained = mergeItems(st, r.items, avoid);
            ctx.log(`翻页第 ${st.page} 次：新增 ${gained} 条`);
          } else if (a.action === 'sort' || a.action === 'filter_time' || a.action === 'filter_duration') {
            const label = { sort: '切换排序', filter_time: '筛选发布时间', filter_duration: '筛选视频时长' }[a.action];
            prog(`${label}`);
            const r = await call({ sort: 'platform.sort', filter_time: 'platform.filterTime', filter_duration: 'platform.filterDuration' }[a.action], a.action === 'sort' ? { mode: a.mode } : { range: a.range });
            st.applied[`${a.action}:${a.mode || a.range}`] = st.usedKeywords.length;
            if (a.action === 'sort') st.sorted = true;
            gained = mergeItems(st, r.items, avoid);
            ctx.log(`${label}（${a.mode || a.range}）${r.ok === false ? '：页面上没找到这个选项' : `：新增 ${gained} 条`}`);
            if (r.ok === false) st.hint = '页面上没有这个筛选项，换个动作';
          } else if (a.action === 'open_detail') {
            const c = st.candidates.find((x) => x.id === a.id);
            prog(`正在看：${String(c?.title || '').slice(0, 16)}`);
            const d = await call('platform.openDetail', { id: a.id });
            opened.add(a.id);
            if (d) { if (d.type === 'image') st.candidates = st.candidates.filter((x) => x.id !== a.id); else mergeItems(st, [d], avoid); }
            gained = 1;
            ctx.log(`看完详情：${String(d?.title || '').slice(0, 20)}（${d?.durationSec ?? '?'} 秒，${d?.stats?.likes ?? '?'} 赞）`);
            // 找到一条先显示一条：看过详情、时长合适、好替换的，先放进结果里（最后评审再定最终 5 条）
            const it = d && d.type !== 'image' ? { ...(st.candidates.find((x) => x.id === a.id) || {}), ...d } : null;
            // 客户已经在列表里点「用这条做」了：不再往结果里插新行（状态由 /use 收尾）
            if (it && S.project(p.id).state === 'finding' && (!it.durationSec || it.durationSec <= 60) && heuristicSwap(it, { productCount: (p.mentions?.products || []).length }) >= SWAP_MIN) {
              const n = db.get("SELECT COUNT(*) n FROM benchmarks WHERE project_id=? AND status IN ('found','candidate')", p.id).n;
              if (n < FIND_TARGET) {
                // 边找边出的这几条没有 AI 评语：按规则拼一句（不调 AI、不扣积分）
                db.run(`INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,'found',?) ON CONFLICT(project_id,platform,item_id) DO NOTHING`, newId('bm'), p.id, acc, platform, it.id, withComments(it), n + 1, ruleReason(it, p), { swap: heuristicSwap(it, { productCount: (p.mentions?.products || []).length }) }, now());
                S.emit(acc, { type: 'project', projectId: p.id, fields: ['benchmarks'] });
              }
            }
          } else if (a.action === 'read_comments') {
            prog('正在读评论区');
            const d = await call('platform.readComments', { id: a.id });
            commented.add(a.id); st.commentReads++;
            mergeItems(st, [d], avoid);
            gained = 1;
            ctx.log(`读评论：${String(d?.commentText || '').slice(0, 40)}…`);
          }
        } catch (e) {
          if ([ERR.RISK_CONTROL, ERR.AGENT_OFFLINE, ERR.NEED_VERIFY, ERR.NO_LOGIN].includes(e.code)) handleClientError(e);
          ctx.warn(`动作执行失败（${a.action}）：${e.message}`);
          st.hint = `上一个动作执行失败：${e.message}`;
        }
        st.lastAction = a.action; st.lastGained = gained;
        st.noProgress = gained > 0 ? 0 : st.noProgress + 1;
        save();
        prog(st.candidates.length ? `已看 ${st.candidates.length} 条视频，挑选中` : '搜索中');
      }
      if (st.usedKeywords.length) rememberKeywords(db, acc, st.usedKeywords);
      if (st.stoppedBy) ctx.log(`找对标结束：${st.stoppedBy}，用已找到的 ${st.candidates.length} 条进入评审`);

      // —— 3. 两轮评审 ——
      // 客户已经选好了：评审会调 AI（花钱）也会改 state，直接停在这里，只把会话还回去
      if (S.project(p.id).state !== 'finding') {
        try { await call('find.end', { sessionId: ctx.job.id }, 30000); } catch (_) {}
        ctx.log('客户已选好，找对标提前结束');
        finishFindProgress();
        return { skipped: true, reason: '客户已选好' };
      }
      if (!st.candidates.length) {
        S.setFindProgress(p.id, { status: 'empty', text: '这次没找到合适的视频', risk: null });
        try { await call('find.end', { sessionId: ctx.job.id }, 30000); } catch (_) {}
        throw new NonRetryableError(ERR.BAD_INPUT, st.feedback?.message || '没有找到可用的对标视频。建议换个更常见的产品词，或调整补充需求后重新找。');
      }
      const reviewed = await ctx.step('review', async () => review(S, ctx, p, st, opened, commented, call));
      try { await call('find.end', { sessionId: ctx.job.id }, 30000); } catch (_) {}

      // —— 4. 落库 + 记忆 ——
      const shown = memoryIds(db, acc, 'shown');
      // 至少 2 条是历史没推荐过的（灵感引擎「长期记忆」）
      const easy = reviewed.filter((x) => (x.swap_score ?? 1) >= SWAP_MIN); // 太难替换的直接不出现
      let top = easy.slice(0, FIND_TARGET);
      const fresh = easy.filter((x) => !shown.has(x.id));
      if (top.filter((x) => !shown.has(x.id)).length < 2 && fresh.length >= 2) top = [...fresh.slice(0, 2), ...easy.filter((x) => !fresh.slice(0, 2).includes(x))].slice(0, FIND_TARGET);
      if (!top.length) {
        S.setFindProgress(p.id, { status: 'empty', text: '这次没找到合适的视频', risk: null });
        throw new NonRetryableError(ERR.BAD_INPUT, '这次没找到好上手的同行爆款，换个说法再试一次');
      }
      // 评审是 await，中间客户可能又选了：落库前再确认一次（别把客户选的删掉、别把 state 改回 choosing）
      if (S.project(p.id).state !== 'finding') {
        try { await call('find.end', { sessionId: ctx.job.id }, 30000); } catch (_) {}
        ctx.log('客户已选好，找对标不再落库');
        finishFindProgress();
        return { skipped: true, reason: '客户已选好' };
      }
      db.tx(() => {
        db.run("DELETE FROM benchmarks WHERE project_id=? AND status IN ('candidate','found')", p.id);
        top.forEach((it, i) => {
          db.run(`INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,'candidate',?)
            ON CONFLICT(project_id,platform,item_id) DO UPDATE SET item=excluded.item, rank=excluded.rank, reason=excluded.reason, scores=excluded.scores`,
            newId('bm'), p.id, acc, platform, it.id, withComments(it), i + 1, it.reason || '', { hook: it.hook_strength, replicability: it.replicability, swap: it.swap_score, swapReason: it.swap_reason, swapDetail: it.swap_detail, structureMatch: it.structure_match, suggestedType: it.suggested_type }, now());
          db.run('INSERT OR REPLACE INTO benchmark_memory(account_id,platform,item_id,kind,title,created_at) VALUES(?,?,?,?,?,?)', acc, platform, it.id, 'shown', it.title || '', now());
        });
      });
      // 落库后后台预取原视频 + 封面，列表/详情就能站内直接播放（不阻塞出列表，也不影响评语生成）
      if (S.useRedfox?.(platform)) {
        for (const it of top) {
          try {
            const row = db.get('SELECT id FROM benchmarks WHERE project_id=? AND platform=? AND item_id=?', p.id, platform, it.id);
            if (row) S.flow?.prefetchBenchmark?.(p.id, row.id);
          } catch (e) { ctx.warn(`排原视频预取失败（${it.id}）：${e.message}`); }
        }
      }
      let feedback = '';
      try { feedback = await S.llm(ctx, 'findFeedback', { industry: p.industry, goal: p.goal, brief: p.brief, picks: top, likeThreshold: parseLikeThreshold(p.brief) }, { json: false, model: S.cfg.llm.models.review }); } catch (_) {}
      // 等评语那几秒客户可能已经点了「用这条做」：只有还在找时才改回「等你挑」，别把客户弹回列表
      const stillFinding = S.project(p.id).state === 'finding';
      S.updateProject(p.id, stillFinding ? { stage: 'benchmarks', state: 'choosing', find_feedback: feedback || null, cover: top[0]?.cover || null } : { find_feedback: feedback || null });
      S.setFindProgress(p.id, { status: 'done', text: `给你找到 ${top.length} 条同行爆款，挑一条喜欢的`, picked: top.length, risk: null });
      S.notify(acc, { projectId: p.id, kind: 'action', title: `给你找到 ${top.length} 条同行爆款，挑一条喜欢的`, body: top.map((x) => `「${String(x.title).slice(0, 18)}」`).join(' ') });
      ctx.progress(1, `找到 ${top.length} 条对标`);
      return { count: top.length, stoppedBy: st.stoppedBy, rounds: st.rounds };
    },
  };
}

async function review(S, ctx, p, st, opened, commented, call) {
  const likeThreshold = parseLikeThreshold(p.brief);
  const goodDur = (c) => !c.durationSec || (c.durationSec >= 6 && c.durationSec <= 60); // 好替换：≤60 秒
  let pool = st.candidates.filter(goodDur);
  if (pool.length < 3) pool = st.candidates;
  const relaxed = likeThreshold > 0 && !pool.some((c) => (c.stats?.likes || 0) >= likeThreshold);
  const ordered = [...pool].sort((a, b) => (b.stats?.likes || 0) - (a.stats?.likes || 0)).slice(0, 40);
  if (S.project(p.id).state === 'finding') S.setFindProgress(p.id, { status: 'reviewing', text: '正在为你挑最合适的几条' });
  // 第一轮：初筛 6 条
  let shortlist = ordered;
  try {
    const d = await S.llm(ctx, 'reviewFirst', { industry: p.industry, goal: p.goal, brief: p.brief, candidates: ordered, keep: 8, likeThreshold }, { model: S.cfg.llm.models.review });
    const picked = (d?.picks || []).map((x) => ordered[(Number(x.index) || 0) - 1]).filter(Boolean);
    const ids = new Set(picked.map((x) => x.id));
    shortlist = [...picked, ...ordered.filter((x) => !ids.has(x.id))];
    ctx.log(`初筛：从 ${ordered.length} 条里挑出 ${picked.length} 条进入精评`);
  } catch (e) { ctx.warn(`初筛失败，按点赞排序兜底：${e.message}`); }
  const finalists = shortlist.slice(0, 8);
  // 读详情 + 评论（详情缓存复用；预算内；失败跳过）
  // 用户选了「先用已找到的」：不再为评审去打开详情/读评论（避免再触发验证）
  for (const c of (ctx.payload.riskChoice === 'finishNow' ? [] : finalists)) {
    try {
      if (!opened.has(c.id) && opened.size < FIND_BUDGET.maxOpenDetail) { S.setFindProgress(p.id, { text: '正在为你挑最合适的几条' }); Object.assign(c, await call('platform.openDetail', { id: c.id }) || {}); opened.add(c.id); }
      if (!commented.has(c.id) && commented.size < FIND_BUDGET.maxReadComments) { Object.assign(c, await call('platform.readComments', { id: c.id }) || {}); commented.add(c.id); }
    } catch (e) {
      if (e.code === ERR.RISK_CONTROL) { ctx.warn('精评前读详情遇到限流，直接用已有信息评审'); break; }
      ctx.warn(`读详情失败（跳过）：${e.message}`);
    }
  }
  const finals = finalists.filter((c) => c.type !== 'image');
  const swapOpts = { productCount: (S.project(p.id).mentions?.products || []).length };
  if (S.project(p.id).state === 'finding') S.setFindProgress(p.id, { status: 'reviewing', text: '正在为你挑最合适的几条' });
  try {
    const d = await S.llm(ctx, 'reviewFinal', { industry: p.industry, goal: p.goal, brief: p.brief, candidates: finals, likeThreshold, relaxed }, { model: S.cfg.llm.models.review });
    const out = [], seen = new Set();
    for (const x of d?.picks || []) {
      const c = finals[(Number(x.index) || 0) - 1];
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      out.push({ ...c, reason: x.reason || '', hook_strength: x.hook_strength, replicability: x.replicability, structure_match: x.structure_match, suggested_type: x.suggested_type });
    }
    for (const c of finals) if (!seen.has(c.id)) out.push({ ...c, reason: '' });
    return rankBySwap(out, textSwapScores(out, swapOpts), st, swapOpts);
  } catch (e) {
    ctx.warn(`精评失败，按点赞排序兜底：${e.message}`);
    const fallback = finals.map((c) => ({ ...c, reason: '高赞、时长合适' }));
    return rankBySwap(fallback, textSwapScores(fallback, swapOpts), st, swapOpts);
  }
}

/**
 * 好不好替换的代码兜底分（纯文本信号：时长 + 标题规则）。
 * 变装 / 换装视频要好几件产品：客户 @ 了 2 件以上时不扣分（还略加一点），只有 1 件时照旧扣分（2026-12-17）。
 */
export function heuristicSwap(c, { productCount = 0 } = {}) {
  let s = 0.6;
  const d = c.durationSec || 0;
  if (d && d <= 35) s += 0.15; else if (d && d <= 60) s += 0.05; else if (d > 60) s -= 0.3;
  const t = String(c.title || c.desc || '');
  if (/合集|混剪|盘点|vlog|一家人|闺蜜|情侣|全家|特效/i.test(t)) s -= 0.2;
  else if (/变装|换装/.test(t)) s += productCount >= 2 ? 0.05 : -0.2;
  if (/教你|分享|推荐|测评|上手|实拍|讲|告诉你|千万别|怎么选/.test(t)) s += 0.1;
  return Math.max(0, Math.min(1, Math.round(s * 100) / 100));
}

const clamp01 = (x) => Math.max(0, Math.min(1, Number(x)));
const round2 = (x) => Math.round(x * 100) / 100;

/**
 * 「好不好替换」分（老板 2026-12-08 拍板 P1）：不再让 AI 看封面打分，只看文本信号。
 * score = 有精评 replicability 时取 (代码兜底分 + replicability) / 2；没有就只用代码兜底分。
 * @returns {Map<string, {score: number, reason: string}>} id → 分（reason 统一为空）
 */
export function textSwapScores(list, opts = {}) {
  const out = new Map();
  for (const c of list || []) {
    const h = heuristicSwap(c, opts);
    const score = typeof c.replicability === 'number' ? round2((h + clamp01(c.replicability)) / 2) : h;
    out.set(c.id, { score, reason: '' });
  }
  return out;
}

/** 综合排序：精评名次 × 好替换分；难替换（<0.4）的在候选够用时排除 */
export function rankBySwap(ordered, swap, st = {}, opts = {}) {
  const loopPicks = new Set((st.finalPicks || []).map((x) => x.id));
  const n = ordered.length || 1;
  const scored = ordered.map((c, r) => {
    const sw = swap.get(c.id) || { score: heuristicSwap(c, opts) };
    const v = 0.5 * (1 - r / n) + 0.4 * sw.score + (loopPicks.has(c.id) ? 0.1 : 0);
    return { ...c, swap_score: sw.score, swap_reason: sw.reason || '', swap_detail: {}, _v: v };
  }).sort((a, b) => b._v - a._v);
  const easy = scored.filter((c) => c.swap_score >= 0.4);
  const res = easy.length >= 3 ? [...easy, ...scored.filter((c) => c.swap_score < 0.4)] : scored;
  return res.map(({ _v, ...c }) => c);
}

/** 没有 AI 评语时，按看得见的事实拼一句推荐理由（不调 AI、不扣积分） */
function ruleReason(it, p) {
  const bits = [];
  const d = Number(it.durationSec) || 0;
  if (d) bits.push(`${Math.round(d)} 秒`);
  if (it.hasFace !== false) bits.push('单人出镜');
  if (it.stats?.likes) bits.push(`${it.stats.likes >= 1e4 ? `${(it.stats.likes / 1e4).toFixed(1)}w` : it.stats.likes} 赞`);
  const ind = String(p?.industry || '').split(/[、,，]/)[0];
  if (ind) bits.push(`和你的${ind}同类`);
  return bits.length ? `${bits.join(' · ')}，照着它的节奏和镜头换人换产品就行。` : '照着它的节奏和镜头换人换产品就行。';
}

/** mock 里评论区不一定被读到：补 3 条样例评论，让 09 屏的「热门评论」有东西可看（真机环境永远用真实评论） */
function withComments(it0) {
  const { sourceKey, saved, ...it } = it0 || {}; // 找爆款回来的条目里不收存储字段（只能由服务端写）
  if (Array.isArray(it.commentSample) && it.commentSample.length) return it;
  if (process.env.PROVIDER_MODE !== 'mock' && !/mock/.test(String(it.__mock || ''))) return it;
  return { ...it, commentSample: [
    { text: '求链接！这个颜色好正', digg_count: 328, user: { nickname: '小满' } },
    { text: '圈口多大的呀，想给妈妈买一个', digg_count: 176, user: { nickname: '阿珍' } },
    { text: '戴上显气质，主播皮肤也好', digg_count: 92, user: { nickname: 'Lisa' } },
  ] };
}
