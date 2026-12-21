// 变装视频（2026-12-17）：纯函数——像不像换装、送哪几帧、AI 分组 → 每套出现在哪、分段对齐换装点。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outfitHint, outfitPrefilter, pickLookFrames, normalizeLooks, lookSpansOf, planSemanticSegments } from '../src/index.js';

const shot = (i, start, end, outfit = '米白针织开衫+蕾丝长裙', extra = {}) => ({ index: i, start, end, duration: end - start, keyframes: { first: `k/${i}f.jpg`, mid: `k/${i}m.jpg`, last: `k/${i}l.jpg` }, vision: { faceVisible: true, outfit, ...extra } });

test('OUTFIT-1：outfitHint 只看文字，标题 / 话题 / 音乐名里有换装词才算', () => {
  assert.deepEqual(outfitHint({ title: '一秒卡点变装 #ootd' }).likely, true);
  assert.ok(outfitHint({ title: '普通分享', music: { title: '卡点神曲' } }).words.includes('卡点'));
  assert.equal(outfitHint({ title: '这个手镯太好看了' }).likely, false);
  assert.equal(outfitHint(null).likely, false);
});

test('OUTFIT-2：outfitPrefilter——口播带货 / 单人单套不花钱看穿搭，像换装的才看', () => {
  const same = [shot(0, 0, 4), shot(1, 4, 8), shot(2, 8, 12)];
  assert.equal(outfitPrefilter({ item: { title: '这条裙子太显瘦了' }, shots: same }).run, false, '一直同一套、标题也不像');
  assert.equal(outfitPrefilter({ item: { title: '卡点变装' }, shots: same }).run, true, '标题像换装');
  const diff = [shot(0, 0, 4), shot(1, 4, 8, '黑色吊带短裙')];
  assert.equal(outfitPrefilter({ item: { title: '' }, shots: diff }).run, true, '前后穿搭描述差别很大');
  const inShot = [shot(0, 0, 12, '浅色上衣', { outfitChangeInShot: true })];
  assert.equal(outfitPrefilter({ item: {}, shots: inShot }).run, true, '单镜头转圈换装');
  const longSingle = [shot(0, 0, 14.6, '红色蛋糕裙')];
  assert.equal(outfitPrefilter({ item: { title: '一秒变装' }, shots: longSingle }).run, true, '单个长镜头、标题像换装：要看');
  assert.equal(outfitPrefilter({ item: { title: '好美的裙子～' }, shots: longSingle }).run, false, '单个长镜头、标题不像：不花钱');
  assert.equal(outfitPrefilter({ item: { title: '变装' }, shots: [shot(0, 0, 3)] }).run, false, '只有一个短镜头');
  const noPeople = [{ index: 0, start: 0, end: 5, vision: { faceVisible: false, outfit: '' } }, { index: 1, start: 5, end: 9, vision: { faceVisible: false, outfit: '' } }];
  assert.equal(outfitPrefilter({ item: { title: '变装' }, shots: noPeople }).run, false, '画面里没有人');
  const fast = Array.from({ length: 8 }, (_, i) => shot(i, i, i + 1));
  assert.equal(outfitPrefilter({ item: {}, shots: fast, industry: '服饰鞋包' }).run, true, '服饰类快切');
  assert.equal(outfitPrefilter({ item: {}, shots: fast, industry: '美妆个护' }).run, false);
});

test('OUTFIT-3：pickLookFrames——短镜头 1 帧、长镜头首中尾；超上限时保住穿搭变化两侧', () => {
  const fr = pickLookFrames([shot(0, 0, 1.5), shot(1, 1.5, 6)], 32);
  assert.deepEqual(fr.map((f) => `${f.shot}${f.kind}`), ['0mid', '1first', '1mid', '1last']);
  assert.match(fr[0].label, /^#0 0\.8s$/);
  const many = Array.from({ length: 40 }, (_, i) => shot(i, i * 0.5, i * 0.5 + 0.5, i < 23 ? '米白两件套' : '黑色吊带短裙'));
  const cap = pickLookFrames(many, 10);
  assert.equal(cap.length, 10);
  assert.ok(cap.some((f) => f.shot === 22) && cap.some((f) => f.shot === 23), '换装两侧的镜头一定送');
  assert.ok(cap.every((f, i) => i === 0 || f.t >= cap[i - 1].t), '按时间排好');
});

test('OUTFIT-4：normalizeLooks——按帧归属推算每套的时间，首尾相接、全程覆盖；镜头内换装标「大约」', () => {
  const shots = [shot(0, 0, 4), shot(1, 4, 8), shot(2, 8, 12, '黑色吊带短裙'), shot(3, 12, 16, '黑色吊带短裙'), shot(4, 16, 20)];
  const frames = pickLookFrames(shots, 32);
  // 第 2 个镜头（8~12s）里 8.2s 还是第 1 套、10s 起换成第 2 套；最后一个镜头又换回第 1 套
  const lookAt = (t) => (t >= 9.5 && t < 16 ? 2 : 1);
  const data = { isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: [{ id: 1, desc: '米白两件套', role: '主推' }, { id: 2, desc: '黑色吊带短裙', role: '主推' }], frames: frames.map((f) => ({ label: f.label, look: lookAt(f.t) })) };
  const L = normalizeLooks(data, shots, frames, { total: 20 });
  assert.equal(L.detected, true);
  assert.equal(L.items.length, 2);
  assert.deepEqual(L.runs.map((r) => [r.look, r.start, r.end]), [[1, 0, 9.1], [2, 9.1, 16], [1, 16, 20]]);
  assert.deepEqual(L.items[0].ranges, [[0, 9.1], [16, 20]]);
  assert.equal(L.changes[0].approx, true, '9.1s 是镜头里面估出来的');
  assert.equal(L.changes[1].approx, false, '16s 是硬切');
  assert.equal(L.items[0].thumbKey, 'k/0f.jpg');
  assert.deepEqual(lookSpansOf(L, 8, 14), [{ look: 1, start: 8, end: 9.1 }, { look: 2, start: 9.1, end: 14 }]);
  assert.equal(lookSpansOf({ detected: false }, 0, 4), null);
});

test('OUTFIT-5：normalizeLooks 判「不是变装」的几种情况', () => {
  const shots = [shot(0, 0, 4), shot(1, 4, 8)];
  const frames = pickLookFrames(shots, 32);
  const base = { isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: [{ id: 1, desc: 'A' }, { id: 2, desc: 'B' }] };
  assert.equal(normalizeLooks({ ...base, isOutfitChange: false }, shots, frames).detected, false, 'AI 判否');
  assert.equal(normalizeLooks({ ...base, confidence: 0.4, frames: frames.map((f, i) => ({ label: f.label, look: i < 3 ? 1 : 2 })) }, shots, frames).detected, false, '把握不够');
  assert.equal(normalizeLooks({ ...base, frames: frames.map((f) => ({ label: f.label, look: 1 })) }, shots, frames).detected, false, '只分出一套');
  // 第 2 套只在最后一个 0.6 秒的镜头里一闪而过（< 1 秒）
  const s3 = [shot(0, 0, 4), shot(1, 4, 7.4), shot(2, 7.4, 8)];
  const f3 = pickLookFrames(s3, 32);
  const flash = normalizeLooks({ ...base, frames: f3.map((f) => ({ label: f.label, look: f.shot === 2 ? 2 : 1 })) }, s3, f3);
  assert.equal(flash.detected, false, '其它几套都一闪而过');
  assert.equal(normalizeLooks(null, shots, frames).detected, false);
  assert.equal(normalizeLooks({ ...base, frames: [{ label: '对不上', look: 1 }] }, shots, frames).detected, false, '分组对不上送出去的图');
});

test('OUTFIT-6：planSemanticSegments 的硬边界——换装点一定切开；某套不到 4 秒才并进相邻段并标 mixed', () => {
  const shots = Array.from({ length: 16 }, (_, i) => ({ index: i, start: i * 2, end: i * 2 + 2 }));
  const parts = [{ start: 0, end: 8.7, part: '钩子' }, { start: 8.7, end: 20, part: '展示' }, { start: 20, end: 32, part: '引导' }];
  const segs = planSemanticSegments(shots, { parts, total: 32, hardCuts: [9, 16.6] });
  const bounds = segs.map((s) => s.start).concat(segs[segs.length - 1].end);
  assert.ok(bounds.includes(9) && bounds.includes(16.6), JSON.stringify(bounds));
  assert.ok(!bounds.includes(8.7), '8.7 吸附到换装点 9');
  assert.ok(segs.every((s) => !s.mixed));
  assert.ok(segs.every((s) => s.duration >= 4));
  // 每 2 秒换一次（每套都不到 4 秒）：2026-12-18 起不跨换装点并段，每套各自一段（短段生成时取参考窗口）
  const fast = planSemanticSegments(shots, { parts: [], total: 32, hardCuts: [2, 4, 6, 8] });
  assert.deepEqual(fast.slice(0, 4).map((s) => [s.start, s.end]), [[0, 2], [2, 4], [4, 6], [6, 8]]);
  assert.ok(fast.every((s) => !s.mixed));
  // 12-18 真机那条卡点变装：0~4.16 变装前 + 8 套各约 0.5 秒 → 9 段，正好切在换装点上
  const cuts = [4.163, 4.68, 5.2, 5.72, 6.24, 6.76, 7.29, 7.8];
  const kd = planSemanticSegments([{ index: 0, start: 0, end: 8.846 }], { parts: [{ start: 0, end: 4.16 }, { start: 4.16, end: 8.846 }], total: 8.846, hardCuts: cuts });
  assert.equal(kd.length, 9);
  assert.deepEqual(kd.slice(1).map((s) => s.start), cuts);
  // 没有硬边界时行为不变
  const plain = planSemanticSegments(shots, { parts: [{ start: 0, end: 16, part: 'a' }, { start: 16, end: 32, part: 'b' }], total: 32 });
  assert.deepEqual(plain.map((s) => [s.start, s.end]), [[0, 16], [16, 32]]);
  assert.ok(plain.every((s) => !('mixed' in s)));
});

test('OUTFIT-7：pickLookFrames 抽样模式——长镜头从原视频按固定间隔抽（卡点变装常被当成一个长镜头），短镜头照旧用关键帧', () => {
  // 12-16 那条：14.6 秒被当成 1 个镜头，只看首中尾 3 张，第 1 套（披肩）只在第一张里，认不出来
  const one = pickLookFrames([shot(0, 0, 14.627)], 32, { sample: true });
  assert.ok(one.length >= 25 && one.length <= 32, String(one.length));
  assert.ok(one.every((f) => f.kind === 'sample' && f.key === null));
  assert.ok(one.some((f) => f.t > 3.5 && f.t < 4.5), '换装点附近有帧');
  const mixed = pickLookFrames([shot(0, 0, 1), shot(1, 1, 9)], 10, { sample: true });
  assert.equal(mixed[0].kind, 'mid', '短镜头用现成关键帧');
  assert.ok(mixed.slice(1).every((f) => f.kind === 'sample'));
  assert.ok(mixed.length <= 10);
  // 两帧之间的中点就是换装点；缩略图标注指向第一张帧
  const data = { isOutfitChange: true, kind: '前后对比', confidence: 0.9, looks: [{ id: 1, desc: '披肩+红裙' }, { id: 2, desc: '红裙单穿' }], frames: one.map((f) => ({ label: f.label, look: f.t < 3.9 ? 1 : 2 })) };
  const L = normalizeLooks(data, [shot(0, 0, 14.627)], one, { total: 14.627 });
  assert.equal(L.detected, true);
  assert.ok(Math.abs(L.changes[0].at - 3.9) < 0.5, String(L.changes[0].at));
  assert.equal(L.items[0].thumbKey, null);
  assert.equal(L.items[0].thumbLabel, one[0].label);
});
