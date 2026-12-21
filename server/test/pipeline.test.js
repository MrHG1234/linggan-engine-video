// 流水线纯逻辑：好不好替换排序、动作校验、关键词硬规则、口播检查、替换指令、提示词优先级、配音指纹。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankBySwap, heuristicSwap, textSwapScores, mergeItems } from '../src/pipeline/find.js';
import { validateAction, FIND_BUDGET } from '../src/pipeline/find-validator.js';
import { normalizeKeywordPlan, checkKeywordRule, enforceKeywordRule } from '../src/pipeline/keywords.js';
import { checkScript, normalizeLines } from '../src/pipeline/script.js';
import { buildPrompt, imageRolesOf, segVoiceHash, qcScore, checkOptimizedPrompt, optimizeVideoPrompt } from '../src/pipeline/render.js';
import { PROMPTS, BASE_PROMPT, PRIORITY } from '../src/prompts/index.js';
import { makeMockLLM } from '../src/providers/llm/mock.js';
import { makeModeration } from '../src/providers/misc/index.js';

test('好不好替换：时长 >60 秒、多人混剪的分低；难替换的在够用时排到后面', () => {
  assert.ok(heuristicSwap({ durationSec: 20, title: '教你挑手镯' }) > heuristicSwap({ durationSec: 90, title: '闺蜜合集混剪' }));
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }];
  const swap = new Map([['a', { score: 0.2 }], ['b', { score: 0.8 }], ['c', { score: 0.7 }], ['d', { score: 0.9 }]]);
  const out = rankBySwap(list, swap);
  assert.equal(out.at(-1).id, 'a', '难替换的排最后');
  assert.ok(out.every((x) => typeof x.swap_score === 'number'));
  assert.deepEqual(out[0].swap_detail, {}, '不再有看封面的细分项');
  // 不够 3 条好替换的时候不排除
  assert.equal(rankBySwap([{ id: 'a' }, { id: 'b' }], new Map([['a', { score: 0.1 }], ['b', { score: 0.2 }]])).length, 2);
});

test('好不好替换只用文本信号：有 replicability 取平均，没有就等于代码兜底分（不再看封面）', () => {
  const a = { id: 'a', durationSec: 20, title: '教你挑手镯', replicability: 0.8 };
  const b = { id: 'b', durationSec: 90, title: '闺蜜合集混剪' };
  const m = textSwapScores([a, b]);
  assert.equal(m.get('a').score, Math.round(((heuristicSwap(a) + 0.8) / 2) * 100) / 100);
  assert.equal(m.get('b').score, heuristicSwap(b));
  assert.equal(m.get('a').reason, '');
  // replicability 超出 0~1 也按 0~1 夹住（不会把分算爆）
  const c = { id: 'c', durationSec: 20, title: '分享', replicability: 3 };
  assert.equal(textSwapScores([c]).get('c').score, Math.round(((heuristicSwap(c) + 1) / 2) * 100) / 100);
  assert.equal(textSwapScores([]).size, 0);
  // 分被带进排序结果
  const ranked = rankBySwap([a, b], m);
  assert.equal(ranked[0].swap_score, m.get(ranked[0].id).score);
});

test('mergeItems：过滤图文、同一条只算一次、7 天内生成过的不再推荐', () => {
  const st = { candidates: [] };
  const n = mergeItems(st, [{ id: '1', type: 'video' }, { id: '1', type: 'video' }, { id: '2', type: 'image' }, { id: '3', type: 'video' }], new Set(['3']));
  assert.equal(n, 1);
  assert.deepEqual(st.candidates.map((c) => c.id), ['1']);
});

test('动作校验：白名单、重复搜索、不在候选里的 id、预算', () => {
  const st = { usedKeywords: ['手镯'], candidates: [{ id: '123456789' }], page: 0, opened: new Set(), commented: new Set(), actions: 0, startedAt: Date.now() };
  assert.equal(validateAction({ action: 'hack' }, st).ok, false);
  assert.match(validateAction({ action: 'search', keyword: '手镯' }, st).reason, /搜过/);
  assert.equal(validateAction({ action: 'open_detail', id: '999999999' }, st).ok, false);
  assert.equal(validateAction({ action: 'open_detail', id: '123456789' }, st).ok, true);
  assert.equal(validateAction({ action: 'search', keyword: '玉镯' }, { ...st, actions: FIND_BUDGET.maxActions }).fatal, true);
});

test('关键词：自然流必须 2 泛化 1 精准，不满足时兜底修正', () => {
  const plan = normalizeKeywordPlan({ routes: [{ keywords: [{ text: '和田玉手镯分享', kind: 'precise' }, { text: '手镯', kind: 'precise' }] }, { keywords: ['玉镯推荐'] }] });
  assert.equal(plan.keywords.length, 3);
  assert.ok(checkKeywordRule(plan.keywords, '自然流').length > 0);
  const fixed = enforceKeywordRule(plan.keywords, '自然流');
  assert.deepEqual(checkKeywordRule(fixed, '自然流'), []);
  assert.deepEqual(checkKeywordRule(enforceKeywordRule(plan.keywords, '付费流'), '付费流'), []);
});

test('口播检查：照搬原话、太长、禁用词、句数', async () => {
  const sentences = [{ start: 0, end: 2, text: '你是不是也挑不到合适的手镯' }, { start: 2, end: 4, text: '今天教你三秒看出好坏' }];
  const mod = makeModeration({ moderation: { provider: 'local' } });
  const lines = normalizeLines({ lines: [{ index: 0, text: '你是不是也挑不到合适的手镯呀' }, { index: 1, text: '全网最低价，第一好用，这一款真的是我用过最最最好用的一款没有之一' }] }, sentences);
  const kinds = (await checkScript(lines, sentences, mod)).map((p) => p.kind);
  assert.ok(kinds.includes('originality'));
  assert.ok(kinds.includes('length'));
  assert.ok(kinds.includes('taboo'));
  const ok = normalizeLines({ lines: [{ index: 0, text: '手镯总选不对？' }, { index: 1, text: '三招教你分好坏' }] }, sentences);
  assert.deepEqual(await checkScript(ok, sentences, mod), []);
});

test('替换指令（D83）：画布式短草稿，@图片N 指代，产品以图为准、不写产品外观、不复述原片、不用否定句，背景默认不变', () => {
  const engine = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '编辑' };
  const t = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [], relay: null, productName: '手镯', extraPrompt: '手镯再宽一点' });
  // 2026-12-17：没选人物 → 保留原视频里的人；没选背景图 → 保留原视频背景
  assert.match(t, /^编辑@视频1，保持@视频1中的人物（长相、发型、体型）、人物动作、神态、口型、镜头运动、构图、节奏和背景场景不变。/);
  assert.doesNotMatch(t, /另一位模特/, '不再默认换成陌生模特');
  assert.match(t, /明显不同/, '没给产品图时产品照旧换成另一款');
  assert.match(t, /补充要求：手镯再宽一点$/m);
  assert.doesNotMatch(t, /【/, '不再是六段式模板');
  assert.doesNotMatch(t, /不要|不得|不添加|禁止/, '草稿里没有否定句');
  assert.ok(t.length < 400, `草稿要短（现在 ${t.length} 字）`);
  // 有人物图 + 产品图 + 上一段末帧：编号按 人物 → 产品 → 末帧 排
  const t2 = buildPrompt({ contract: { edit_prompt: '纯白色同款型简约裙装，保留首帧披白色毛绒披肩' }, engine, person: { mode: 'asset', images: [{}, {}] }, products: [{}, {}], relay: { url: 'x' }, productName: '裙子' });
  assert.match(t2, /将@图片3、@图片4中的裙子替换进@视频1/);
  assert.match(t2, /以@图片3、@图片4为准/);
  assert.match(t2, /人物换成@图片1、@图片2中的人物/);
  assert.match(t2, /@图片5是上一段的最后一帧/);
  assert.doesNotMatch(t2, /纯白|同款型|披肩/, 'LLM 写的 edit_prompt 不再进视频提示词');
  // 背景参考图：排在产品图后面、末帧前面；背景不再写进「保持不变」
  const ts = buildPrompt({ engine, person: { mode: 'asset', images: [{}] }, products: [{}], relay: { url: 'x' }, scene: { url: 's' }, productName: '裙子' });
  assert.match(ts, /把@视频1的背景换成@图片3中的场景/);
  assert.match(ts, /@图片4是上一段的最后一帧/);
  assert.doesNotMatch(ts, /背景场景不变/);
  assert.doesNotMatch(ts, /人物（长相、发型、体型）/, '选了人物就不保留原人物');
  const roles = imageRolesOf({ engine, person: { mode: 'asset', images: [{}] }, products: [{}], relay: { url: 'x' }, scene: { url: 's' }, productName: '裙子' });
  assert.deepEqual(roles.map((r) => r.label), ['@图片1', '@图片2', '@图片3', '@图片4']);
  assert.match(roles[2].role, /背景参考图/);
  // 背景换相近场景是开关（EDIT_SCENE_MODE=similar）
  const t3 = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [{}], relay: null, productName: '手镯', sceneMode: 'similar' });
  assert.match(t3, /背景换成与@视频1同类型、氛围相近的场景/);
  assert.doesNotMatch(t3, /背景场景不变/);
  // HappyWan：参考@视频1（全能参考的写法）
  const hw = buildPrompt({ engine: { ...engine, editOpen: '参考' }, person: { mode: 'none', images: [] }, products: [{}], relay: null, productName: '裙子' });
  assert.match(hw, /^参考@视频1，/);
  const plain = buildPrompt({ engine: { refLabel: (i) => `参考图${i + 1}`, videoLabel: '参考视频', editOpen: '参考' }, person: { mode: 'none', images: [] }, products: [{}], relay: null, productName: '裙子' });
  assert.match(plain, /^以参考视频为母版，/);
  assert.doesNotMatch(plain, /参考参考视频/);
});

test('提示词优化结果的硬校验（D83）：丢指代 / 多编号 / 超长 / 空 → 退回草稿', () => {
  const o = { videoLabel: '@视频1', imageLabels: ['@图片1', '@图片2'], maxLen: 800 };
  assert.equal(checkOptimizedPrompt('参考@视频1，将@图片1、@图片2中的裙子换上。', o), '');
  assert.match(checkOptimizedPrompt('', o), /为空/);
  assert.match(checkOptimizedPrompt('将@图片1、@图片2中的裙子换上。', o), /母版视频/);
  assert.match(checkOptimizedPrompt('参考@视频1，将@图片1中的裙子换上。', o), /@图片2/);
  assert.match(checkOptimizedPrompt('参考@视频1，将@图片1、@图片2、@图片3中的裙子换上。', o), /多出了不存在的参考图 @图片3/);
  assert.match(checkOptimizedPrompt(`参考@视频1，@图片1、@图片2${'很'.repeat(900)}`, o), /过长/);
  assert.match(checkOptimizedPrompt('【全局设定】参考@视频1，@图片1、@图片2', o), /分镜模板/);
  // HappyWan 旧写法（HAPPYWAN_REF_STYLE=plain）同样能校验
  assert.match(checkOptimizedPrompt('参考视频里换上参考图1、参考图4', { videoLabel: '参考视频', imageLabels: ['参考图1'] }), /参考图4/);
});

test('提示词优化（D83）：每次提交前带 skill 调 LLM；同一草稿只调一次；结果不合格退回草稿；网络错误交给队列重试', async () => {
  const engine = { name: 'happywan', label: 'HappyWan', refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '参考', promptSkill: 'wan3-prompt-optimizer', promptMode: '全能参考' };
  const calls = [];
  let reply = { prompt: '参考@视频1，人物动作神态不变，将@图片1中的裙子换上身。', notes: 'ok' };
  const S = {
    cfg: { videoPrompt: { optimize: true, model: 'qwen-plus', maxLen: 800 } },
    async llm(ctx, id, params, opts) { calls.push({ id, params, opts }); if (reply instanceof Error) throw reply; return reply; },
  };
  const logs = [];
  const ctx = { log: (m) => logs.push(m), warn: (m) => logs.push(`WARN ${m}`) };
  const st = {};
  const roles = [{ label: '@图片1', role: '客户的裙子参考图' }];
  const a = await optimizeVideoPrompt(S, ctx, { engine, draft: '草稿A @视频1 @图片1', roles, segIdx: 0, st, save: () => {} });
  assert.equal(a.prompt, reply.prompt);
  assert.equal(a.opt.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, 'videoPromptOptimize');
  assert.match(calls[0].params.skillText, /万相3\.0 视频提示词优化/, 'skill 全文要一起发给 LLM');
  assert.equal(calls[0].params.draft, '草稿A @视频1 @图片1');
  // 同一份草稿（重试 / 让出 worker 后回来）不再重复调用
  const a2 = await optimizeVideoPrompt(S, ctx, { engine, draft: '草稿A @视频1 @图片1', roles, segIdx: 0, st, save: () => {} });
  assert.equal(a2.prompt, reply.prompt);
  assert.equal(calls.length, 1);
  // LLM 把编号写丢 → 退回草稿
  reply = { prompt: '参考@视频1，换上裙子。' };
  const b = await optimizeVideoPrompt(S, ctx, { engine, draft: '草稿B @视频1 @图片1', roles, segIdx: 1, st, save: () => {} });
  assert.equal(b.prompt, '草稿B @视频1 @图片1');
  assert.equal(b.opt.ok, false);
  assert.ok(logs.some((l) => l.startsWith('WARN') && l.includes('@图片1')));
  // 网络类错误：抛给队列重试，不跳过优化
  const e = Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
  reply = e;
  await assert.rejects(optimizeVideoPrompt(S, ctx, { engine, draft: '草稿C @视频1 @图片1', roles, segIdx: 2, st, save: () => {} }), /timeout/);
  // 关掉开关就直接用草稿
  const off = await optimizeVideoPrompt({ ...S, cfg: { videoPrompt: { optimize: false } } }, ctx, { engine, draft: '草稿D', roles, segIdx: 3, st, save: () => {} });
  assert.equal(off.prompt, '草稿D');
});

test('两个 skill 都在、能读；Seedance / HappyWan 各用各的', async () => {
  const { loadSkill } = await import('../src/prompts/skills/index.js');
  assert.match(loadSkill('seedance-prompt-optimizer').text, /name: sd25-pe/);
  assert.match(loadSkill('wan3-prompt-optimizer').text, /name: wan3-prompt-optimizer/);
  assert.equal(loadSkill('nope'), null);
  const sys = PROMPTS.videoPromptOptimize.build({ draft: 'x', skillTitle: 'T', skillText: 'SKILL-BODY', engineLabel: 'HappyWan', videoLabel: '@视频1', imageRoles: [{ label: '@图片1', role: '裙子参考图' }] }).system;
  assert.match(sys, /<skill>\nSKILL-BODY\n<\/skill>/);
  assert.match(sys, /产品外观只以参考图为准/);
  assert.match(sys, /@图片1：裙子参考图/);
});

test('提示词：替换逻辑，优先级 合规 > 替换规则 > 补充需求，没有矛盾表述', () => {
  assert.match(PRIORITY, /合规红线.*替换规则.*客户补充需求/);
  assert.doesNotMatch(BASE_PROMPT, /禁止.{0,6}复刻|去重/);
  assert.match(BASE_PROMPT, /替换/);
  const params = { industry: '珠宝玉石', goal: '自然流', brief: '手镯', productName: '手镯', sentences: [{ start: 0, end: 2, text: '你好' }], analysis: {}, segments: [{ index: 0, start: 0, end: 5, duration: 5, shots: [] }], hasPerson: false, original: '原句', current: '现在', durationSec: 2 };
  for (const id of ['script', 'scriptLine', 'segmentContract']) {
    const sys = PROMPTS[id].build(params).system;
    assert.ok(sys.includes(PRIORITY), `${id} 缺少统一优先级`);
    assert.doesNotMatch(sys, /补充需求[^。\n]{0,12}最高优先级|优先级最高/, `${id} 里补充需求不能排第一`);
  }
  for (const [id, p] of Object.entries(PROMPTS)) assert.ok(p.customerLabel, `${id} 缺少客户看得懂的扣费说明`);
  const contract = PROMPTS.segmentContract.build(params).system;
  assert.match(contract, /差不多的场景/);
  assert.match(contract, /每一段会直接生成成片用的画面/);
});

test('mock 精评给出 replicability，替换分据此算（不再有看封面的打分调用）', async () => {
  const llm = makeMockLLM({ latencyMs: 0 });
  const candidates = [{ id: '1', durationSec: 20, title: '教你挑手镯', stats: { likes: 900 } }, { id: '2', durationSec: 120, title: '合集混剪', stats: { likes: 10 } }];
  const r = await llm.chat({ task: 'reviewFinal', json: true, meta: { candidates, goal: '自然流' } });
  const scored = candidates.map((c, i) => ({ ...c, replicability: r.data.picks.find((p) => p.index === i + 1)?.replicability }));
  const m = textSwapScores(scored);
  for (const c of scored) { assert.equal(typeof m.get(c.id).score, 'number'); assert.ok(m.get(c.id).score >= 0 && m.get(c.id).score <= 1); }
});

test('配音指纹：只看与这一段重叠的句子', () => {
  const sc = { voice: { lines: [{ index: 0, hash: 'a', start: 0, duration: 2 }, { index: 1, hash: 'b', start: 6, duration: 2 }] } };
  const seg1 = { start: 0, end: 5 }, seg2 = { start: 5, end: 10 };
  const h1 = segVoiceHash(sc, seg1), h2 = segVoiceHash(sc, seg2);
  const sc2 = { voice: { lines: [{ index: 0, hash: 'a', start: 0, duration: 2 }, { index: 1, hash: 'CHANGED', start: 6, duration: 2 }] } };
  assert.equal(segVoiceHash(sc2, seg1), h1, '第 2 句改了，第 1 段不受影响');
  assert.notEqual(segVoiceHash(sc2, seg2), h2);
  assert.equal(segVoiceHash({ voice: null }, seg1), 'silent');
});

test('自动检查打分：硬性问题直接 0 分', () => {
  assert.equal(qcScore({ hardFail: true, productScore: 1, faceScore: 1, defectScore: 1 }), 0);
  assert.equal(qcScore({ productScore: 1, faceScore: 1, defectScore: 1 }), 1);
});
