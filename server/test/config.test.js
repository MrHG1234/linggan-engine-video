// 配置：每段直出清晰度（2026-12-08 拍板 P5）——默认 720p，跟着 SEGMENT_RESOLUTION / FINAL_RESOLUTION / SEEDANCE_RESOLUTION 走；
// PREVIEW_RESOLUTION 已废弃（配了只提示一次，不再生效）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

const KEYS = ['LJ_SKIP_DOTENV', 'DATA_DIR', 'APP_SECRET', 'SEGMENT_RESOLUTION', 'FINAL_RESOLUTION', 'SEEDANCE_RESOLUTION', 'PREVIEW_RESOLUTION'];

/** 在隔离的环境里加载一次配置，结束后把环境变量还原 */
function withEnv(env, fn) {
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { LJ_SKIP_DOTENV: '1', DATA_DIR: mkdtempSync(join(tmpdir(), 'lj-cfg-')), APP_SECRET: 'test-secret' }, env);
  try { return fn(); } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test('每段直出清晰度：默认 720p；finalResolution 是它的别名', () => {
  withEnv({}, () => {
    const cfg = loadConfig();
    assert.equal(cfg.video.segmentResolution, '720p');
    assert.equal(cfg.video.finalResolution, cfg.video.segmentResolution);
    assert.equal(cfg.video.previewResolution, undefined, '低清小样那档已经删掉');
  });
});

test('每段直出清晰度：SEGMENT_RESOLUTION > FINAL_RESOLUTION > SEEDANCE_RESOLUTION', () => {
  withEnv({ FINAL_RESOLUTION: '1080p' }, () => {
    const cfg = loadConfig();
    assert.equal(cfg.video.segmentResolution, '1080p');
    assert.equal(cfg.video.finalResolution, '1080p');
  });
  withEnv({ SEEDANCE_RESOLUTION: '480p' }, () => assert.equal(loadConfig().video.segmentResolution, '480p'));
  withEnv({ SEGMENT_RESOLUTION: '1080p', FINAL_RESOLUTION: '480p' }, () => assert.equal(loadConfig().video.segmentResolution, '1080p'));
});

test('PREVIEW_RESOLUTION 已废弃：提醒一次，但不再影响清晰度', () => {
  withEnv({ PREVIEW_RESOLUTION: '480p' }, () => {
    const warned = [];
    const orig = console.warn;
    console.warn = (...a) => warned.push(a.join(' '));
    try { assert.equal(loadConfig().video.segmentResolution, '720p'); } finally { console.warn = orig; }
    assert.equal(warned.filter((w) => w.includes('PREVIEW_RESOLUTION')).length, 1);
    assert.ok(!warned.some((w) => w.includes('480p')), '提示里不打印配置值');
  });
});
