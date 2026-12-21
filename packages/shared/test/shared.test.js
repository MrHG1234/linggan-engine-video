import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJson, planSegments, planSemanticSegments, similarity, longestCommonSubstring, findTaboo, parseLikeThreshold, buildAigcMeta, goalOf, SEGMENT_MAX_SEC } from '../src/index.js';

test('parseJson：代码块、思考标签、前后废话、尾逗号、中文引号', () => {
  assert.deepEqual(parseJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJson('<think>想一想</think>好的：{"a":[1,2,],}'), { a: [1, 2] });
  assert.deepEqual(parseJson('结果如下 [{"x":“y”}] 完毕'), [{ x: 'y' }]);
  assert.throws(() => parseJson('完全不是 JSON'), (e) => e.code === 'BAD_JSON');
  assert.throws(() => parseJson(''));
});

test('planSegments：默认每段 ≤5 秒（小样 3~5 秒一段）、≥4 秒，沿镜头边界，覆盖全片', () => {
  assert.equal(SEGMENT_MAX_SEC, 5);
  const shots = [[0, 2.5], [2.5, 6], [6, 9.2], [9.2, 10], [10, 25], [25, 27]].map(([start, end], index) => ({ index, start, end }));
  const segs = planSegments(shots, { total: 27 });
  assert.ok(segs.length >= 3);
  for (const s of segs) { assert.ok(s.duration <= 10.0001, `段太长 ${s.duration}`); assert.ok(s.duration >= 4 - 1e-6, `段太短 ${s.duration}`); }
  assert.ok(segs.filter((s) => s.duration <= 5.0001).length >= segs.length / 2, '大部分段应在 5 秒以内');
  assert.equal(segs[0].start, 0);
  assert.equal(segs.at(-1).end, 27);
  for (let i = 1; i < segs.length; i++) assert.ok(Math.abs(segs[i].start - segs[i - 1].end) < 1e-6, '段之间不能有空隙');
  // 15 秒的长镜头要被硬切
  assert.ok(segs.some((s) => s.shotIndexes.includes(4) && s.duration < 15));
});

test('planSemanticSegments：按 AI 段落边界切，而不是按 5 秒均分', () => {
  // 真人出镜口播：32 秒单镜头，AI 认定四段结构
  const shots = [{ index: 0, start: 0, end: 32.015 }];
  const sentences = [
    { start: 0, end: 8.9 }, { start: 8.9, end: 16.6 },
    { start: 23.5, end: 25.8 }, { start: 28.3, end: 32.0 },
  ];
  const parts = [
    { start: 0, end: 8.9, part: '钩子', purpose: '建立信任' },
    { start: 8.9, end: 16.6, part: '痛点暗示', purpose: '唤起需求' },
    { start: 16.6, end: 25.8, part: '产品展示', purpose: '展示款式' },
    { start: 25.8, end: 32.015, part: '权威引导', purpose: '降低门槛' },
  ];
  const segs = planSemanticSegments(shots, { parts, sentences, total: 32.015 });
  // 四段，正好对应 AI 的结构，而不是 32/5 算出来的 7 段
  assert.equal(segs.length, 4, `应当是 4 段，实际 ${segs.length}`);
  assert.deepEqual(segs.map((s) => s.part), ['钩子', '痛点暗示', '产品展示', '权威引导']);
  // 每段都要有各自的职责，否则 LLM 写出的编辑指令会重复
  assert.equal(new Set(segs.map((s) => s.purpose)).size, 4);
  // 覆盖全片、段间无空隙、单段不超 30 秒
  assert.equal(segs[0].start, 0);
  assert.equal(segs.at(-1).end, 32.015);
  for (let i = 1; i < segs.length; i++) assert.ok(Math.abs(segs[i].start - segs[i - 1].end) < 1e-6, '段之间不能有空隙');
  for (const s of segs) { assert.ok(s.duration <= 30.0001, `段太长 ${s.duration}`); assert.ok(s.duration >= 4 - 1e-6, `段太短 ${s.duration}`); }
  // 每段都要能指回那个唯一镜头
  for (const s of segs) assert.deepEqual(s.shotIndexes, [0]);
});

test('planSemanticSegments：没有段落时退回句子断点，不在句子中间切', () => {
  const shots = [{ index: 0, start: 0, end: 20 }];
  const sentences = [{ start: 0, end: 9 }, { start: 9, end: 20 }];
  const segs = planSemanticSegments(shots, { sentences, total: 20 });
  assert.equal(segs.length, 2);
  assert.equal(segs[0].end, 9, '切点应落在第一句结尾');
  assert.equal(segs[1].start, 9);
});

test('planSemanticSegments：段落超过模型上限时按句子断点再拆', () => {
  const shots = [{ index: 0, start: 0, end: 50 }];
  const sentences = [{ start: 0, end: 9 }, { start: 9, end: 17 }, { start: 17, end: 25 }, { start: 25, end: 34 }, { start: 34, end: 42 }, { start: 42, end: 50 }];
  const parts = [{ start: 0, end: 50, part: '全程', purpose: '一个大段' }];
  const segs = planSemanticSegments(shots, { parts, sentences, total: 50 });
  assert.ok(segs.length >= 2, '50 秒必须拆成多段');
  for (const s of segs) assert.ok(s.duration <= 30.0001, `段太长 ${s.duration}`);
  // 拆出来的切点都应该落在句子结尾上，不能切在句子中间
  const sentenceEnds = new Set(sentences.map((x) => x.end));
  for (const s of segs.slice(0, -1)) assert.ok(sentenceEnds.has(Math.round(s.end * 1000) / 1000), `切点 ${s.end} 不在句子断点上`);
});

test('planSemanticSegments：段落被并成一段时，段落角色也要合并（不能只剩中点那一支）', () => {
  // 真实 LLM 对 32 秒单镜头给出的 5 段：最后两段分别 4.8 秒 / 3.7 秒。
  // 3.7 秒不足编辑模型 4 秒下限 → 会被并进前一段；若只留「卖点暗示」，
  // 这一段就丢了「引导收藏」的收尾职责，编辑指令会少一半内容。
  const shots = [{ index: 0, start: 0, end: 32.015 }];
  const parts = [
    { start: 0, end: 8.9, part: '钩子', purpose: '建立情绪' },
    { start: 8.9, end: 16.6, part: '氛围强化', purpose: '延续氛围' },
    { start: 16.6, end: 23.5, part: '产品展示', purpose: '展示细节' },
    { start: 23.5, end: 28.3, part: '卖点暗示', purpose: '形成记忆点' },
    { start: 28.3, end: 32.015, part: '引导收藏', purpose: '收尾呼应' },
  ];
  const segs = planSemanticSegments(shots, { parts, total: 32.015 });
  const last = segs.at(-1);
  assert.ok(last.duration >= 4, `末段要够 4 秒：${last.duration}`);
  assert.equal(last.part, '卖点暗示 + 引导收藏', `末段吞并了两段，角色要合并：${last.part}`);
  assert.ok(last.purpose.includes('形成记忆点') && last.purpose.includes('收尾呼应'), `职责也要合并：${last.purpose}`);
  // 没被合并的段保持原样
  assert.equal(segs[0].part, '钩子');
});

test('planSemanticSegments：AI 给的段落首尾没对齐 / 有重叠 / 超出片长时不能切出坏段', () => {
  const shots = [{ index: 0, start: 0, end: 20 }];
  const parts = [
    { start: 0, end: 9, part: 'A' },
    { start: 8, end: 15, part: 'B' },   // 和上一段重叠 1 秒
    { start: 15, end: 26, part: 'C' },  // 超出片长 6 秒
  ];
  const segs = planSemanticSegments(shots, { parts, total: 20 });
  assert.ok(segs.length >= 1);
  assert.equal(segs[0].start, 0);
  assert.equal(segs.at(-1).end, 20, '最后一段必须收到片尾');
  for (let i = 1; i < segs.length; i++) assert.ok(segs[i].start >= segs[i - 1].end - 1e-6, '段之间不能重叠');
  for (const s of segs) assert.ok(s.end <= 20.0001, `段不能超出片长：${s.end}`);
});

test('相似度 / 最长公共子串：用于「不照搬原话」检查', () => {  assert.ok(similarity('今天教你三秒看出好坏', '今天教你三秒看出好坏') > 0.95);
  assert.ok(similarity('今天教你三秒看出好坏', '上手一戴温润质感就出来了') < 0.3);
  assert.equal(longestCommonSubstring('你是不是也挑不到手镯', '你是不是也很纠结'), 5);
});

test('广告法禁用词与点赞门槛解析', () => {
  assert.ok(findTaboo('全网最低价，第一品牌').length >= 2);
  assert.equal(findTaboo('温润细腻，日常好搭').length, 0);
  assert.equal(parseLikeThreshold('和田玉手镯，千赞以上优先'), 1000);
  assert.equal(parseLikeThreshold('1万赞以上的'), 10000);
  assert.equal(parseLikeThreshold('没有要求'), 0);
});

test('AI 生成隐式标识字段齐全', () => {
  const m = buildAigcMeta({ producer: 'lingjing-video', produceId: 'rnd_1', digestSource: 'x' });
  for (const k of ['Label', 'ContentProducer', 'ProduceID', 'ReservedCode1', 'ContentPropagator', 'PropagateID', 'ReservedCode2']) assert.ok(k in m, k);
  assert.equal(m.ProduceID, 'rnd_1');
});

test('流量目标定义', () => {
  for (const k of ['自然流', '付费流', '转私域']) { const g = goalOf(k); assert.equal(g.key, k); assert.ok(g.cta && g.ctaExamples.length && g.reviewWeights.length); }
});
