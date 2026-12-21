// prepVideo：只做探测 + 切镜头 + 抽关键帧 + 封面；**不再**在客户端切生成段
// （2026-12-15 改造：分段要由服务端 AI 看懂内容后按语义决定，客户端预切片段的边界和服务端最终用的对不上）。
// 用 ffmpeg 合成一条小视频，只写到 os.tmpdir()。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { synthVideo } from '@lj/media';
import { prepVideo } from '../src/agent/prep.js';

let dir, src;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lj-prep-test-'));
  src = join(dir, 'src.mp4');
  // 两个镜头：20 秒长镜头 + 6 秒短镜头，共 26 秒；低分辨率保证快
  await synthVideo(src, { width: 160, height: 288, fps: 10, audio: 'none', fontFile: null, scenes: [{ dur: 20, color: '0x1E3A8A' }, { dur: 6, color: '0xF5F5F4' }] });
});
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test('prepVideo 不再切生成段：分段交给服务端 AI 决定', async () => {
  const stages = new Set();
  const prep = await prepVideo(src, { workDir: join(dir, 'w1'), onProgress: (x) => stages.add(x.stage) });
  assert.deepEqual(prep.segments, [], '客户端不应该再预制生成段');
  assert.ok(existsSync(prep.cover), '封面要抽出来');
  assert.ok(!stages.has('segments'), '进度里不应再有「切分生成段」这一步');
  // 探测和抽帧还在
  assert.ok(prep.meta.duration > 20, `duration=${prep.meta.duration}`);
  assert.ok(prep.shots.length >= 2, `shots=${prep.shots.length}`);
  for (const s of prep.shots) {
    assert.deepEqual(Object.keys(s.keyframes).sort(), ['first', 'last', 'mid']);
    for (const f of Object.values(s.keyframes)) assert.ok(existsSync(f), `关键帧文件不存在：${f}`);
  }
});

test('传入旧的 segment 参数也不报错（兼容老调用）', async () => {
  const prep = await prepVideo(src, { workDir: join(dir, 'w2'), segment: { max: 5, min: 4 } });
  assert.deepEqual(prep.segments, []);
  assert.ok(prep.shots.length >= 2);
});
