// 2026-12-17：只换口播稿的实测里，原片标题只出现 4 秒，却被三帧推算成 0~81 秒，后面每段都画了标题；
// 同时标题被 AI 换了说法、没产品时提示词还让模型「换另一款产品」（把衣服换了色）。这里锁住三处修正。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectTexts, textsToMeasure, textRunAround, changedRatio } from '../src/pipeline/texts.js';
import { buildPrompt, imageRolesOf } from '../src/pipeline/render.js';
import { regionSamples, ffmpeg } from '@lj/media';

// 一个 160 秒的长镜头，标题只在开头那帧认出来（三帧推算 = 0~80 秒）
const longShot = [{ index: 0, start: 0, end: 160, vision: { framesSent: ['first', 'mid', 'last'], texts: [
  { text: '2026年直播电商', box: { x: 0.1, y: 0.05, w: 0.8, h: 0.06 }, style: '标题', frames: ['first'] },
  { text: '直播带货这个行业啊', box: { x: 0.1, y: 0.75, w: 0.8, h: 0.05 }, style: '字幕', frames: ['first'] },
] } }];

test('TEXTSPAN-1：三帧推算的长镜头标题会被量；字幕不量；量到的时间 collectTexts 以它为准', () => {
  assert.deepEqual(collectTexts(longShot).map((t) => [t.start, t.end]), [[0, 40], [0, 40]], '修正前：按三帧推算成 0~40 秒（只送首尾两帧时是 0~80）');
  const m = textsToMeasure(longShot);
  assert.equal(m.length, 1, '只量标题，不量字幕');
  assert.equal(m[0].id, 't0_0');
  assert.ok(m[0].refT < 0.1, '从认出文字的开头那帧找');
  const shots = structuredClone(longShot);
  shots[0].vision.texts[0].span = [0, 4.25];
  const t = collectTexts(shots);
  assert.deepEqual([t[0].start, t[0].end], [0, 4.25]);
  assert.deepEqual([t[1].start, t[1].end], [0, 40], '没量的照旧');
});

test('TEXTSPAN-2：找文字的连续出现区间（变化像素比例；手挡一下不算消失）', () => {
  const on = Buffer.alloc(32, 200), off = Buffer.alloc(32, 60);
  const blip = Buffer.from(on); blip.fill(60, 0, 16); // 半个框被挡住
  assert.equal(changedRatio(on, on), 0);
  assert.equal(changedRatio(on, off), 1);
  // 0~4 秒有字（0.5 秒一帧：第 0..8 帧），第 3 帧被挡了一下，之后一直没有
  const frames = [on, on, on, blip, on, on, on, on, on, off, off, off, off, off, off, off];
  assert.deepEqual(textRunAround({ start: 0, step: 0.5, frames }, 0.05), [0, 4.25]);
  // 从中间认出来的也能往两边找
  const mid = [off, off, off, on, on, on, on, off, off];
  assert.deepEqual(textRunAround({ start: 10, step: 0.5, frames: mid }, 12), [11.25, 13.25]);
  // 一直都在：整段
  assert.deepEqual(textRunAround({ start: 0, step: 0.5, frames: [on, on, on] }, 0), [0, 1.5]);
  assert.equal(textRunAround({ start: 0, step: 0.5, frames: [] }, 0), null);
});

test('TEXTSPAN-3：真 ffmpeg：画面上方的「标题」只在前 4 秒，量出来约 0~4 秒', { skip: !process.env.FFMPEG_PATH }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'txtspan-'));
  try {
    const src = join(dir, 'v.mp4');
    // 12 秒竖屏：背景是缓慢变化的噪声画面，前 4 秒上方有一块白底「标题」
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=25:duration=12', '-vf', "drawbox=x=40:y=30:w=280:h=50:color=white:t=fill:enable='lt(t,4)'", '-pix_fmt', 'yuv420p', src]);
    const smp = await regionSamples(src, { start: 0, end: 12, box: { x: 0.1, y: 0.04, w: 0.8, h: 0.09 }, step: 0.5, out: join(dir, 'r.raw') });
    assert.ok(smp.frames.length >= 23 && smp.frames.length <= 25, `应有约 24 帧，实际 ${smp.frames.length}`);
    const run = textRunAround(smp, 0.05);
    assert.ok(run[0] === 0 && run[1] >= 3.5 && run[1] <= 4.6, `量出来 ${run}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('NOPRODUCT-1：没有产品（只换口播）→ 提示词不写「换另一款产品」，人物穿着照原片', () => {
  const engine = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '参考' };
  const t = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [], relay: { url: 'x' }, productName: '产品', sceneMode: 'similar', noProduct: true });
  assert.doesNotMatch(t, /另一款|明显不同|替换进/, t);
  assert.match(t, /人物（长相、发型、体型、穿着）/);
  assert.match(t, /人物的服装、配饰和手里拿的东西保持@视频1里的原样/);
  assert.match(t, /人物和服装的外观与它保持一致/);
  assert.match(imageRolesOf({ engine, person: { mode: 'none', images: [] }, products: [], relay: { url: 'x' }, noProduct: true })[0].role, /人物和服装外观/);
  // 有产品名但没图（老行为不变）：照旧换成另一款
  const old = buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [], relay: null, productName: '手镯' });
  assert.match(old, /另一款手镯/);
});
