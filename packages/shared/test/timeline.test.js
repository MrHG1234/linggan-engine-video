// 口播长度适配（2026-12-17）：拆句不改字、估时长、原速排句（不加速）、句级截点、片尾续拍分截。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitScript, speechChars, estimateSec, placeLines, cutPoint, planTimeline, tailChunks, TIMING } from '../src/index.js';

test('TL-1：拆句只拆不改字，长句按逗号再拆', () => {
  const t = '姐妹们这条裙子真的太显瘦了！腰这里是收的，上身特别好看。\n喜欢的赶紧点下面小黄车';
  const parts = splitScript(t);
  assert.deepEqual(parts, ['姐妹们这条裙子真的太显瘦了！', '腰这里是收的，上身特别好看。', '喜欢的赶紧点下面小黄车']);
  assert.equal(parts.join('').replace(/\s/g, ''), t.replace(/\s/g, ''), '拼回去一字不差');
  const long = '这条裙子的面料是进口的三醋酸，垂感特别好，夏天穿也不闷，而且不容易起皱，出差放行李箱里拿出来直接穿。';
  assert.ok(splitScript(long, { max: 20 }).every((x) => x.length <= 22));
  assert.equal(splitScript(long, { max: 20 }).join(''), long);
});

test('TL-2：按 5 字/秒估时长，标点不算字', () => {
  assert.equal(speechChars('你好，世界！abc 12'), 9);
  assert.equal(estimateSec(['一二三四五', '一二三四五六七八九十']), 3 + TIMING.gap);
});

test('TL-3：原速排句——AI 改写的句子不早于原句开口；说不完往后顺延，不压缩', () => {
  const { lines, speechEnd } = placeLines([{ index: 0, dur: 2.6, origStart: 0.5 }, { index: 1, dur: 4, origStart: 2 }, { index: 2, dur: 1, origStart: 9 }], { s0: 0.5 });
  assert.deepEqual(lines.map((x) => [x.start, x.end]), [[0.5, 3.1], [3.35, 7.35], [9, 10]], '第 2 句被顺延到第 1 句说完 + 停顿；第 3 句仍按原片 9 秒开口');
  assert.equal(speechEnd, 10);
  // 客户自己的稿子：一句接一句
  const c = placeLines([{ index: 0, dur: 2, origStart: null }, { index: 1, dur: 3, origStart: null }], { s0: 1 });
  assert.deepEqual(c.lines.map((x) => [x.start, x.end]), [[1, 3], [3.25, 6.25]]);
});

test('TL-4：句级截点——截在需要时间之后第一句的末尾；太晚就找镜头切换处', () => {
  const sentences = [{ end: 29.8 }, { end: 33.1 }, { end: 40 }];
  assert.equal(cutPoint({ need: 31.5, total: 90, sentences }), 33.1);
  // 下一句 40 秒才结束（晚了 8.5 秒）：用 31.5 附近的镜头切换处
  assert.equal(cutPoint({ need: 31.5, total: 90, sentences: [{ end: 29.8 }, { end: 40 }], shots: [{ end: 31.9 }, { end: 36 }] }), 31.9);
  // 都没有：就截在需要的时间
  assert.equal(cutPoint({ need: 31.5, total: 90, sentences: [{ end: 40 }] }), 31.5);
});

test('TL-5：整条计划——过长续拍、过短截取、差不多原样；AI 改写的不截', () => {
  assert.deepEqual(planTimeline({ total: 90, speechEnd: 120.5 }), { mode: 'extend', need: 121.5, total: 90, cutAt: null, extendSec: 31.5 });
  const cut = planTimeline({ total: 90, speechEnd: 30.5, sentences: [{ end: 29.8 }, { end: 33.1 }] });
  assert.equal(cut.mode, 'cut');
  assert.equal(cut.cutAt, 33.1);
  assert.equal(planTimeline({ total: 20, speechEnd: 18.8 }).mode, 'keep');
  assert.equal(planTimeline({ total: 90, speechEnd: 30, allowCut: false }).mode, 'keep', 'AI 改写的作品保留原片结尾');
});

test('TL-6：片尾续拍分截——每截 ≤5 秒、整秒生成、不少于 2 秒，实际用的加起来等于要补的', () => {
  const c = tailChunks(31.5);
  assert.equal(c.length, 7);
  assert.ok(c.every((x) => x.gen <= 5 && x.gen >= 2 && Number.isInteger(x.gen)));
  assert.ok(Math.abs(c.reduce((a, x) => a + x.keep, 0) - 31.5) < 0.01);
  assert.deepEqual(tailChunks(0.8), [{ gen: 2, keep: 0.8 }], '差 0.8 秒也续拍（生成 2 秒，用 0.8 秒），不靠放慢画面');
  assert.deepEqual(tailChunks(0), []);
});
