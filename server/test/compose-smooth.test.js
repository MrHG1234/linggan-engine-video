// D84：合成成片不卡顿 —— 生成段时长对不上原段时均匀变速（不定格）、24→30 帧运动插帧（不重复帧）、
// 同一镜头被切开的接缝短交叉淡化。用真 ffmpeg 造会动的测试画面，逐帧比哈希数「重复帧」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planFit, fitClip, joinClips, probe, ffmpeg, normalizeClip } from '@lj/media';
import { composeSeams } from '../src/pipeline/compose.js';

/** 造一条会动的测试视频（testsrc2 每帧都在变） */
async function moving(out, { dur, fps, w = 160, h = 288 }) {
  await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=${fps}:duration=${dur}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', out]);
  return out;
}
/** 数「和上一帧几乎一样」的帧（= 重复帧 / 定格帧）：相邻帧亮度差均值 < 0.3。
 *  不能用帧哈希比：有损编码后重复帧解码出来不是逐像素相同。 */
async function dupFrames(file) {
  const { stdout } = await ffmpeg(['-i', file, '-an', '-vf', 'tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-']);
  const diffs = [...stdout.matchAll(/YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
  return { frames: diffs.length + 1, dups: diffs.filter((d) => d < 0.3).length };
}

test('planFit：差得不多就整段均匀变速，不定格；差太多才变速到上限再补一点', () => {
  const slow = planFit(4.041667, 4.4);
  assert.ok(Math.abs(slow.factor - 4.4 / 4.041667) < 1e-5, '4.04 秒的生成段放慢约 9% 到 4.4 秒');
  assert.equal(slow.padSec, 0);
  assert.deepEqual(planFit(5, 4.4), { factor: 0.88, padSec: 0 }, '比原段长就均匀加快');
  const far = planFit(3, 4.4, 0.15);
  assert.equal(far.factor, 1.15, '最多变速 15%');
  assert.equal(far.padSec, 0.95, '剩下的才定格补齐');
  assert.deepEqual(planFit(0, 4.4), { factor: 1, padSec: 0 });
});

test('composeSeams：原片同一个镜头被切成两段 → 接缝短淡化；原片本来就在这里切镜头 → 硬切', () => {
  const segs = [{ shot_indexes: [0] }, { shot_indexes: [0, 1] }, { shot_indexes: [2] }, { shot_indexes: [2] }];
  assert.deepEqual(composeSeams(segs, 0.2), [0.2, 0, 0.2]);
  assert.deepEqual(composeSeams(segs, 0), [0, 0, 0], '关掉淡化就全是硬切');
  assert.deepEqual(composeSeams([{ shot_indexes: [] }, { shot_indexes: [0] }], 0.2), [0], '镜头信息缺失按硬切');
});

test('fitClip：24 帧、短了 10% 的生成段 → 30 帧、时长按帧数精确、没有定格和重复帧（旧的 normalizeClip 有一大串）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-fit-'));
  const src = await moving(join(dir, 'gen.mp4'), { dur: 2, fps: 24 });
  const r = await fitClip(src, join(dir, 'fit.mp4'), { width: 180, height: 320, fps: 30, duration: 2.2, interp: 'mci' });
  assert.equal(r.interpolated, 'mci');
  assert.equal(r.padSec, 0);
  const a = await dupFrames(r.out);
  assert.equal(a.frames, 66, '2.2 秒 × 30 帧');
  assert.ok(a.dups <= 2, `重复帧应 ≤2（只允许最后一两帧补齐）：实测 ${a.dups}`);
  const info = await probe(r.out);
  assert.equal(info.width, 180);
  assert.equal(info.fps, 30);
  // 对照：旧做法（fps 转换 + 末帧定格）会有大量重复帧
  const old = await normalizeClip(src, join(dir, 'old.mp4'), { width: 180, height: 320, fps: 30, duration: 2.2 });
  const b = await dupFrames(old);
  assert.ok(b.dups >= 15, `旧做法应有大量重复/定格帧：实测 ${b.dups}`);
});

test('fitClip：帧率本来就对、时长也对 → 不插帧（省时间）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-fit2-'));
  const src = await moving(join(dir, 'gen.mp4'), { dur: 1, fps: 30 });
  const r = await fitClip(src, join(dir, 'fit.mp4'), { width: 160, height: 288, fps: 30, duration: 1, interp: 'mci' });
  assert.equal(r.interpolated, null);
  assert.equal(r.factor, 1);
  assert.equal((await dupFrames(r.out)).frames, 30);
});

test('joinClips：有淡化的接缝按淡化时长重叠（总时长 = 各段之和 - 淡化），全是硬切时无损拼接', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-join-'));
  const a = await fitClip(await moving(join(dir, 'a.mp4'), { dur: 1.1, fps: 30 }), join(dir, 'na.mp4'), { width: 160, height: 288, fps: 30, duration: 1.1 });
  const b = await fitClip(await moving(join(dir, 'b.mp4'), { dur: 1.1, fps: 30 }), join(dir, 'nb.mp4'), { width: 160, height: 288, fps: 30, duration: 1.1 });
  const faded = await joinClips([a.out, b.out], join(dir, 'faded.mp4'), { seams: [0.2] });
  assert.equal((await dupFrames(faded)).frames, 60, '1.1 + 1.1 - 0.2 = 2.0 秒');
  const cut = await joinClips([a.out, b.out], join(dir, 'cut.mp4'), { seams: [0] });
  assert.equal((await dupFrames(cut)).frames, 66);
});
