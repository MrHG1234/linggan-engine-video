// 2026-12-23 线上 prj_098ac9bd：卡点变装 13 套、每套约 0.5 秒，被「其它几套都一闪而过」否掉，成片只换了一套、背景妆容没换、脸被去字涂糊。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickLookFrames, normalizeLooks } from '@lj/shared';
import { matchTextBox, collectTexts, calibrateTexts, eraseOnlyTexts, eraseAllContract, textsInSegment, styledOverlays } from '../src/pipeline/texts.js';
import { sceneChangeLost } from '../src/pipeline/render.js';
import { shouldAutoFinalize } from '../src/pipeline/make.js';
import { isBeatOutfit, dropImageRefs, lookImagePlan, wholeOutfitPrompt } from '../src/pipeline/outfit-whole.js';

const shots = [{ index: 0, start: 0, end: 10.234, keyframes: { first: 'a', mid: 'b', last: 'c' } }];
const cuts = [0, 4, 4.5, 5, 5.5, 6, 6.5, 7.25, 7.75, 8.25, 8.75, 9.25, 9.75];
const lookAt = (t) => cuts.filter((c) => c <= t).length;
const answer = (frames, n) => ({ isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: Array.from({ length: n }, (_, i) => ({ id: i + 1, desc: `第${i + 1}套`, role: '主推' })), frames: frames.map((f) => ({ label: f.label, look: Math.min(n, lookAt(f.t)) })) });

test('FLASH-1：13 套、每套 0.5 秒 → 认出换装并走整条生成；加密抽帧一套都不漏', () => {
  const frames = pickLookFrames(shots, 32, { sample: true, minStep: 0.3 });
  assert.ok(frames.length <= 32);
  assert.equal(new Set(frames.map((f) => f.label)).size, frames.length, '标注不能重复');
  const L = normalizeLooks(answer(frames, 13), shots, frames, { total: 10.234 });
  assert.equal(L.detected, true, L.reason);
  assert.equal(L.items.length, 13);
  assert.equal(isBeatOutfit(L, 10.234), true);
});

test('FLASH-2：只多出一套又一闪而过仍判误判；类型已定为卡点变装就相信它', () => {
  const s = [{ index: 0, start: 0, end: 4, keyframes: { first: 'a', mid: 'b', last: 'c' } }, { index: 1, start: 4, end: 4.6, keyframes: { mid: 'd' } }];
  const fr = pickLookFrames(s, 32);
  const data = { ...answer([], 2), frames: fr.map((f) => ({ label: f.label, look: f.shot + 1 })) };
  assert.equal(normalizeLooks(data, s, fr).detected, false);
  assert.equal(normalizeLooks(data, s, fr, { trusted: true }).detected, true);
});

test('FLASH-3：标题框按 OCR 字行校准，不再盖在脸上；读不到就不拿它去字', () => {
  const lines = [{ text: '答应我！', box: [0.39, 0.51, 0.62, 0.54] }, { text: '这个春天就这么穿', box: [0.23, 0.545, 0.77, 0.58] }, { text: 'SALE', box: [0.1, 0.1, 0.2, 0.12] }];
  const b = matchTextBox('答应我！这个春天就这么穿', lines);
  assert.ok(b.y > 0.49 && b.y + b.h < 0.6 && b.x < 0.24 && b.x + b.w > 0.76, JSON.stringify(b));
  assert.equal(matchTextBox('答应我！这个春天就这么穿', [lines[2]]), null);
  assert.equal(matchTextBox('答应我', []), null);
  const t = collectTexts([{ index: 0, start: 0, end: 4, vision: { texts: [{ text: 'x', box: { x: 0, y: 0, w: 1, h: 1 }, boxUnsure: true }] } }]);
  assert.equal(t[0].boxUnsure, true);
});

test('FLASH-4：优化后把「换背景」写成「维持」要退回草稿', () => {
  const d = '背景换成与@视频1同类型、氛围相近的场景，机位和光线照@视频1。';
  assert.ok(sceneChangeLost(d, '人物替换为@图片1。背景维持@视频1同类型场景，氛围一致。'), '线上那句');
  assert.equal(sceneChangeLost(d, '背景换成同类型、氛围相近的场景，机位照@视频1。'), '');
  assert.equal(sceneChangeLost('保持背景场景不变。', '背景保持不变'), '');
});

test('FLASH-5：自动检查判严重问题就不自动合成', () => {
  const S = { cfg: { autoFinalize: true } };
  const p = { state: 'making', settings: {}, storyboard: { source: { storageKey: 's', bgmKey: 'b', hasAudio: true }, narration: { present: false } } };
  assert.equal(shouldAutoFinalize(S, p, { segments: [{ status: 'preview_ready', hardFail: 1 }] }).reason, 'qc-fail');
  assert.equal(shouldAutoFinalize(S, p, { segments: [{ status: 'preview_ready', hardFail: 0 }] }).run, true);
});

test('FLASH-6：超过 10 套时穿同一件的共用一张定妆照；10 套以内每套一张', () => {
  const mk = (n, prods) => Array.from({ length: n }, (_, i) => ({ lookId: i + 1, kind: 'product', productId: `p${i % prods}` }));
  const a = lookImagePlan(mk(13, 6));
  assert.equal(a.used.length, 10); assert.equal(a.idxOf.get(7), 6, '放得下的照样各用各的'); assert.equal(a.idxOf.get(13), 0); assert.equal(a.idxOf.get(11), 4);
  assert.equal(lookImagePlan(mk(12, 12)).used.length, 12, '12 件都不同：并不了，由调用方提示');
  assert.equal(lookImagePlan(mk(9, 6)).used.length, 9);
  const apps = [0, 1, 0].map((idx, i) => ({ idx, start: i, end: i + 1 }));
  assert.doesNotMatch(wholeOutfitPrompt({ scene: 'x', opening: 'y', apps, names: ['A', 'B'], total: 3 }), /不重复/);
});

test('FLASH-7：标题会放大、显示到 4 秒 → 框取并集、时间按读到的算；没读成的帧跳过', async () => {
  const read = async (t) => (Math.abs(t - 1.01) < 0.3 ? null : t < 4 ? [{ text: '答应我', box: [0.4 - t * 0.03, 0.51, 0.6 + t * 0.03, 0.55 + t * 0.005] }] : []);
  const r = await calibrateTexts([{ id: 't0_0', text: '答应我！', refT: 0.05, shotStart: 0, shotEnd: 10.23 }, { id: 't0_1', text: '别的字', refT: 0.05, shotStart: 0, shotEnd: 10.23 }], read);
  assert.equal(r.t0_1, null);
  assert.equal(r.t0_0.span[0], 0); assert.ok(Math.abs(r.t0_0.span[1] - 4) < 0.1, String(r.t0_0.span));
  assert.ok(r.t0_0.box.w > 0.38, '取放大之后的框');
});

test('FLASH-8：造型方案里指代附图的话去掉', () => {
  assert.equal(dropImageRefs('回到全身位置（与第二张图人物大小位置一致），面向镜头'), '回到全身位置，面向镜头');
  assert.equal(dropImageRefs('白色厚底鞋（呼应原视频图2）'), '白色厚底鞋');
  assert.equal(dropImageRefs('齐肩短发（内扣）'), '齐肩短发（内扣）');
});

test('FLASH-9：卡点变装只擦掉原片标题，不自动加新字；其他类型和自己的口播稿照旧', () => {
  assert.equal(eraseOnlyTexts({ storyboard: { outfitWhole: true }, settings: {} }), true);
  assert.equal(eraseOnlyTexts({ storyboard: {}, settings: { videoType: 'outfit' } }), true, '没走整条生成的变装也一样');
  assert.equal(eraseOnlyTexts({ storyboard: { productWhole: true }, settings: { videoType: 'product' } }), false);
  assert.equal(eraseOnlyTexts({ storyboard: { timeline: { custom: true } }, settings: { videoType: 'outfit' } }), false);
  assert.equal(eraseOnlyTexts(null), false);
  const texts = [{ id: 't0_0', shotIndex: 0, text: '答应我！这个春天就这么穿', box: { x: 0.23, y: 0.5, w: 0.54, h: 0.09 }, style: '标题', start: 0, end: 3.97 }];
  const c = eraseAllContract(texts);
  assert.deepEqual(c.map((x) => [x.action, x.text, x.original]), [['delete', '', '答应我！这个春天就这么穿']]);
  assert.deepEqual(styledOverlays(c, null), [], '合成时没有字可加');
  assert.equal(textsInSegment(texts, { start: 0, end: 10, duration: 10 }).length, 1, '去字用的是原片的框，照样擦');
  assert.deepEqual(eraseAllContract([]), []);
});
