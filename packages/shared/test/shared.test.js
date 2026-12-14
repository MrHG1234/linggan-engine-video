import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJson, planSegments, similarity, longestCommonSubstring, findTaboo, parseLikeThreshold, buildAigcMeta, goalOf, SEGMENT_MAX_SEC } from '../src/index.js';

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

test('相似度 / 最长公共子串：用于「不照搬原话」检查', () => {
  assert.ok(similarity('今天教你三秒看出好坏', '今天教你三秒看出好坏') > 0.95);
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
