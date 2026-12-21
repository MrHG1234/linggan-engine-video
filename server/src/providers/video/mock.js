// Mock 视频生成：把参考片段转色 + 打角标，模拟「换了人和产品」。
// 模拟真实约束：未打码且含人脸的参考视频 → 提交时报 PrivacyInformation（与 Seedance 实测一致），
// 打码后可通过；首次打码重试的第 1 个候选会把黑条画进成片（让质检能抓到并触发重渲）。
// 任务落盘（dataDir/mock-video-tasks），进程重启后仍可轮询（验证续跑幂等）。
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { recolorVideo, stillToVideo } from '@lj/media';
import { AppError, ERR } from '@lj/shared';

export function makeMockVideo(cfg, { name = 'mock', label = '模拟引擎' } = {}) {
  const dir = join(cfg.dataDir, 'mock-video-tasks');
  mkdirSync(dir, { recursive: true });
  const file = (id) => join(dir, `${id}.json`);
  const rendering = new Map();
  const failedOnce = new Set();
  return {
    name, label,
    refLabel: (i) => `@图片${i + 1}`,
    videoLabel: '@视频1',
    editOpen: '编辑',
    // 模拟引擎也走一遍优化（mock LLM 原样返回草稿），让「先优化再提交」的流程在本地就能跑通
    promptSkill: 'seedance-prompt-optimizer',
    promptMode: '视频编辑（@视频1 是唯一编辑母版，参考图提供替换对象）',
    maxRefSeconds: 30.2,
    supportsFirstFrame: true,
    // mock 按真实引擎同一价目「模拟」成本，让报价、扣积分、失败退还在本地就能完整验证
    estimateYuan: (sec, resolution = cfg.video.finalResolution) => sec * (cfg.video.priceBySize[resolution] ?? cfg.video.seedancePrice),
    refundRatioOnFailure: () => 1,
    async submit(req) {
      const m = req.meta || {};
      // 首帧续拍（片尾续拍）：拿首帧做一段 N 秒的视频（轻微推近），模拟「从尾帧往后接着拍」
      if (req.firstFrameUrl) {
        const taskId = `mock-ff-${randomUUID().slice(0, 12)}`;
        writeFileSync(file(taskId), JSON.stringify({ taskId, createdAt: Date.now(), firstFrame: m.localFirstFrame || null, durationSec: req.durationSec || 3 }));
        return { taskId };
      }
      // MOCK_VIDEO_FAIL_FIRST=1：第一次提交的任务在上游「失败」（用于验证失败全额退积分）
      if (cfg.video.mockFailFirst && !failedOnce.has('first')) { failedOnce.add('first'); const t = `mock-fail-${randomUUID().slice(0, 8)}`; writeFileSync(file(t), JSON.stringify({ taskId: t, createdAt: Date.now(), fail: true })); return { taskId: t }; }
      if (m.hasFace && (!m.mask || m.mask === 'none') && !m.disablePrivacySim) {
        throw new AppError(ERR.PRIVACY_VIDEO, 'Seedance 生成失败：InputVideoSensitiveContentDetected.PrivacyInformation（模拟）');
      }
      const taskId = `mock-${randomUUID().slice(0, 12)}`;
      writeFileSync(file(taskId), JSON.stringify({ taskId, createdAt: Date.now(), localVideo: m.localVideo, resolution: req.resolution, hue: 20 + ((m.slot || 0) * 47 + (m.round || 0) * 23) % 300, label: `AI 生成 · 段${(m.segmentIndex ?? 0) + 1} 候选${(m.slot || 0) + 1}`, maskBars: m.mask && m.mask !== 'none' && m.slot === 0 && (m.round || 0) === 0 && m.maskAttempt === 1, durationSec: m.durationSec }));
      return { taskId };
    },
    async poll(taskId) {
      if (!existsSync(file(taskId))) return { status: 'failed', error: new AppError(ERR.PROVIDER_ERROR, '模拟任务不存在') };
      const t = JSON.parse(readFileSync(file(taskId), 'utf8'));
      if (Date.now() - t.createdAt < (cfg.video.mockLatencyMs || 0)) return { status: 'running' };
      if (t.fail) return { status: 'failed', error: new AppError(ERR.PROVIDER_ERROR, '模拟：生成服务繁忙，任务失败') };
      const out = join(dir, `${taskId}.mp4`);
      if (!existsSync(out)) {
        if (!rendering.has(taskId) && t.firstFrame !== undefined) rendering.set(taskId, stillToVideo(t.firstFrame, out + '.tmp.mp4', { duration: t.durationSec || 3 }).then(async () => { const { renameSync } = await import('node:fs'); renameSync(out + '.tmp.mp4', out); }));
        if (!rendering.has(taskId)) rendering.set(taskId, recolorVideo(t.localVideo, out + '.tmp.mp4', { hue: t.hue, label: t.label, maskBars: t.maskBars }).then(async () => { const { renameSync } = await import('node:fs'); renameSync(out + '.tmp.mp4', out); }).finally(() => rendering.delete(taskId)));
        await rendering.get(taskId);
      }
      return { status: 'succeeded', videoUrl: pathToFileURL(out).href, durationSec: t.durationSec, usage: { mock: true }, meta: { maskBarsDrawn: t.maskBars } };
    },
    async cancel() {},
  };
}
