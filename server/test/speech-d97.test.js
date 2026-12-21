// D97：口播作品合并成大段（一段一次生成）+ 第 3 版验证有效的提示词写法
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeSpeechChunks } from '@lj/shared';
import { speechPrompt } from '../src/pipeline/speech-plan.js';

// 瑶姐 lucky 那条 93 秒原片按内容切出来的 8 段（12-19 线上）
const eight = [[0, 6.7], [6.7, 35.3], [35.3, 52.1], [52.1, 58.8], [58.8, 65.3], [65.3, 78.5], [78.5, 82.6], [82.6, 93.2]]
  .map(([start, end], i) => ({ start, end, duration: end - start, shotIndexes: [i], part: `段${i + 1}` }));

test('D97-1 相邻段合并成不超过 20 秒的大段；本身超过 20 秒的不拆；边界只用原来的边界', () => {
  const m = mergeSpeechChunks(eight, { maxSec: 20 });
  assert.deepEqual(m.map((x) => [x.start, x.end]), [[0, 6.7], [6.7, 35.3], [35.3, 52.1], [52.1, 65.3], [65.3, 82.6], [82.6, 93.2]]);
  assert.ok(m.every((x) => x.duration <= 20 || eight.some((e) => e.start === x.start && e.end === x.end)), '超过 20 秒的只能是原来就那么长的段');
  const allBounds = new Set(eight.flatMap((x) => [x.start, x.end]));
  assert.ok(m.every((x) => allBounds.has(x.start) && allBounds.has(x.end)));
  assert.deepEqual(m[3].shotIndexes, [3, 4]);
  assert.equal(m[3].part, '段4 + 段5');
  // 0 = 不合并；一段的不动
  assert.equal(mergeSpeechChunks(eight, { maxSec: 0 }).length, 8);
  assert.equal(mergeSpeechChunks([eight[0]], { maxSec: 20 }).length, 1);
});

test('D97-2 提示词：手是这个人自己的手；节奏跟配音；生成比原片长时按先后顺序做完、不从头重复', () => {
  const base = { text: '哈喽，我们这套满钻复古手镯。', voiceRef: '@音频1', person: { mode: 'talk' }, product: null, plan: { subs: [] }, sceneMode: 'keep' };
  const t = speechPrompt({ ...base, genSec: 16, refSec: 13.1 });
  assert.match(t, /手：两只手都是@视频2里这个人自己的手。/);
  assert.match(t, /每句话开口的时间、语速和停顿跟@音频1一致；/);
  assert.match(t, /时长：成片约 16 秒，比@视频1长；按@视频1的先后顺序把动作和镜头做完，节奏跟着口播放慢一点，不要从头重复@视频1的画面。/);
  assert.doesNotMatch(t, /指甲|瓶子/, '不点名原片里要去掉的东西');
  // 生成和原片差不多长：不写时长那句；没有音色参考：不写跟配音的节奏
  const t2 = speechPrompt({ ...base, voiceRef: '', genSec: 13.5, refSec: 13.1 });
  assert.doesNotMatch(t2, /时长：/);
  assert.doesNotMatch(t2, /语速和停顿/);
  // 只有照片（定妆照）：手照 @图片1；没换人物：不写手
  assert.match(speechPrompt({ ...base, person: { mode: 'anchor' } }), /手：两只手都是@图片1里这个人自己的手。/);
  assert.doesNotMatch(speechPrompt({ ...base, person: { mode: 'none' } }), /手：/);
});

test('D97-3 段状态：排上了在等名额的段显示「排队中」（重做的显示「排队重做中」），不在「制作中 / 还没开始」之间跳', async () => {
  const { segmentStatus } = await import('../src/routes/works.js');
  assert.equal(segmentStatus({ status: 'pending', queued: true }).key, 'queued');
  assert.match(segmentStatus({ status: 'pending', queued: true }).text, /^排队中/);
  assert.match(segmentStatus({ status: 'pending', queued: true, redo: 1 }).text, /^排队重做中/);
  assert.equal(segmentStatus({ status: 'pending' }).key, 'todo', '没排上的照旧是还没开始');
  assert.equal(segmentStatus({ status: 'rendering', redo: 1 }).key, 'redo');
});

test('D97-4 用自己口播稿的口播作品不按换装处理：每段不分第几套（生成和检查都不带换装要求）；卡点变装照旧', async () => {
  const { noLooks, lookPlanOf } = await import('../src/pipeline/assets.js');
  const seg = { start: 0, look_spans: [{ look: 1, start: 0, end: 5 }, { look: 2, start: 5, end: 10 }] };
  const items = { 1: { kind: 'product', productId: 'prd_1' }, 2: { kind: 'plain' } };
  const S = { productSnapshot: () => ({ productId: 'prd_1', name: '满钻复古珠宝套装' }) };
  const speech = { storyboard: { timeline: { custom: true } }, look_map: { items }, product: { productId: 'prd_1' } };
  assert.equal(noLooks(S, speech), true);
  assert.equal(lookPlanOf(S, speech, seg), null);
  const outfit = { storyboard: { outfitWhole: true }, look_map: { items }, product: { productId: 'prd_1' } };
  assert.equal(noLooks(S, outfit), false);
  assert.equal(lookPlanOf(S, outfit, seg).length, 2);
});
