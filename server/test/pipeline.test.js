// 流水线纯逻辑：好不好替换排序、动作校验、关键词硬规则、口播检查、替换指令、提示词优先级、配音指纹。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankBySwap, heuristicSwap, textSwapScores, mergeItems } from '../src/pipeline/find.js';
import { validateAction, FIND_BUDGET } from '../src/pipeline/find-validator.js';
import { normalizeKeywordPlan, checkKeywordRule, enforceKeywordRule } from '../src/pipeline/keywords.js';
import { checkScript, normalizeLines } from '../src/pipeline/script.js';
import { buildPrompt, segVoiceHash, qcScore } from '../src/pipeline/render.js';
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

test('替换指令：没指定人物/产品也要换样子；客户补充要求排在替换规则之后', () => {
  const engine = { refLabel: (i) => `图片${i + 1}` };
  const t = buildPrompt({ contract: null, engine, person: { mode: 'none', images: [] }, products: [], relay: null, productName: '手镯', extraPrompt: '手镯再宽一点' });
  assert.match(t, /长相明显不同/);
  assert.match(t, /外观明显不同的近似款/);
  assert.match(t, /场景/);
  assert.match(t, /在不违反上面替换规则和合规要求的前提下/);
  const t2 = buildPrompt({ contract: { edit_prompt: '严格编辑@视频1：人物替换为{{PERSON_REFS}}，商品替换为{{PRODUCT_REFS}}{{RELAY_REF}}' }, engine, person: { mode: 'asset', images: [{}, {}] }, products: [{}, {}], relay: { url: 'x' }, productName: '手镯' });
  assert.match(t2, /图片1、图片2/);
  assert.match(t2, /图片3、图片4/);
  assert.match(t2, /图片5是上一镜头的最后一帧/);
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
