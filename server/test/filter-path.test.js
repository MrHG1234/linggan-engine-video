// 2026-12-17：Windows 盘符路径进 ffmpeg 滤镜（subtitles= / drawtext fontfile=）时冒号要转义两层，否则 ffmpeg 9 直接报错、合成失败。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { escapeFilterPath, findCjkFont } from '@lj/media';

test('FILTERPATH-1：冒号转义两层；没有冒号的路径（macOS / Linux）不变', () => {
  assert.equal(escapeFilterPath('D:\\a\\b.ass'), 'D\\\\:/a/b.ass');
  assert.equal(escapeFilterPath('/System/Library/Fonts/PingFang.ttc'), '/System/Library/Fonts/PingFang.ttc');
});

test('FILTERPATH-2：真 ffmpeg 能吃下带盘符的字幕 / 字体路径', { skip: !process.env.FFMPEG_PATH || process.platform !== 'win32' }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-fp-'));
  const ass = join(dir, 's.ass');
  writeFileSync(ass, '[Script Info]\nScriptType: v4.00+\nPlayResX: 200\nPlayResY: 200\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,hi\n');
  const font = findCjkFont();
  for (const vf of [`subtitles=${escapeFilterPath(ass)}`, ...(font ? [`drawtext=fontfile=${escapeFilterPath(font)}:text='ok':x=10:y=10`] : [])]) {
    const r = spawnSync(process.env.FFMPEG_PATH, ['-hide_banner', '-y', '-f', 'lavfi', '-i', 'color=white:s=200x200:d=1', '-frames:v', '1', '-update', '1', '-vf', vf, join(dir, 'o.jpg')], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${vf}\n${r.stderr.slice(-400)}`);
  }
});
