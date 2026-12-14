// prepVideo：分段参数透传（服务端默认每段 ≤5 秒）。用 ffmpeg 合成一条小视频，只写到 os.tmpdir()。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { synthVideo } from '@lj/media';
import { SEGMENT_MAX_SEC } from '@lj/shared';
import { prepVideo } from '../src/agent/prep.js';

let dir, src;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lj-prep-test-'));
  src = join(dir, 'src.mp4');
  // 两个镜头：20 秒长镜头（需硬切）+ 6 秒短镜头，共 26 秒；低分辨率保证快
  await synthVideo(src, { width: 160, height: 288, fps: 10, audio: 'none', fontFile: null, scenes: [{ dur: 20, color: '0x1E3A8A' }, { dur: 6, color: '0xF5F5F4' }] });
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const check = (prep, max) => {
  assert.ok(prep.segments.length > 0);
  for (const s of prep.segments) {
    assert.ok(s.duration <= max + 0.01, `段 ${s.index} 时长 ${s.duration} > ${max}`);
    assert.ok(existsSync(s.clip));
  }
  const total = prep.segments.reduce((a, s) => a + s.duration, 0);
  assert.ok(Math.abs(total - prep.meta.duration) < 0.6, `总时长 ${total} vs ${prep.meta.duration}`);
};

test('segment.max=12（服务端默认）透传给分段：每段 ≤12 秒', async () => {
  const stages = new Set();
  const prep = await prepVideo(src, { workDir: join(dir, 'w12'), segment: { max: 12, min: 4 }, onProgress: (x) => stages.add(x.stage) });
  assert.ok(prep.shots.length >= 2, `shots=${prep.shots.length}`);
  for (const s of prep.shots) assert.deepEqual(Object.keys(s.keyframes).sort(), ['first', 'last', 'mid']);
  check(prep, 12);
  assert.ok(prep.segments.length >= 3);
  assert.ok(existsSync(prep.cover));
  assert.deepEqual([...stages], ['probe', 'shots', 'keyframes', 'segments']);
});

test('不传 segment 时默认用 SEGMENT_MAX_SEC（5 秒）', async () => {
  assert.equal(SEGMENT_MAX_SEC, 5);
  const prep = await prepVideo(src, { workDir: join(dir, 'wdef') });
  check(prep, 10); // 默认 5 秒；两个短镜头合不进 5 秒时允许放宽到 2×（不重叠）
});

test('segment.max=30 透传：同一条视频只切成一段', async () => {
  const prep = await prepVideo(src, { workDir: join(dir, 'w30'), segment: { max: 30, min: 4 } });
  assert.equal(prep.segments.length, 1);
  check(prep, 30);
});
