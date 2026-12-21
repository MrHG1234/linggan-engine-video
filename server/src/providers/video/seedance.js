// 字节 Seedance 2.5（火山方舟 contents/generations/tasks，omni_reference edit）。
// 请求格式来自参考代码 build_payloads.py / run_job.py（实测跑通）：
//   content = [text, image_url(role=reference_image)…, video_url(role=reference_video)]
//   omni_reference_task_type=edit, ratio=adaptive, duration=-1, generate_audio=false, watermark=false
// 约束：参考视频必须是网络 URL 且 ≤30.2 秒；含真人脸的人物图必须用 asset://；图片可以 base64。
import { httpJson, needKey, mapErrorCode } from '../http.js';
import { AppError, ERR } from '@lj/shared';

export function makeSeedance(cfg, { fetchImpl = fetch } = {}) {
  const base = cfg.ark.baseUrl.replace(/\/$/, '');
  const H = () => ({ Authorization: `Bearer ${needKey(cfg.ark.apiKey, 'ARK_API_KEY')}` });
  return {
    name: 'seedance',
    label: 'Seedance 2.5',
    refLabel: (i) => `@图片${i + 1}`,    // Seedance 2.5 官方要求用 @图片N 指代参考素材（与 @视频1 一致）
    videoLabel: '@视频1',
    editOpen: '编辑',
    promptSkill: 'seedance-prompt-optimizer',
    promptMode: '视频编辑（@视频1 是唯一编辑母版，参考图提供替换对象）',
    maxRefSeconds: 30.2,
    /** 按清晰度估算（元）；每段直出成片画面，只有一个清晰度 */
    estimateYuan: (sec, resolution = cfg.video.finalResolution) => sec * (cfg.video.priceBySize[resolution] ?? cfg.video.seedancePrice),
    /** 上游失败任务不计费 → 失败时客户这部分积分全额退（含利润）；内容审核拒收同理 */
    refundRatioOnFailure: () => 1,
    buildBody({ prompt, videoUrl, images = [], seed, resolution }) {
      if (!/^https?:\/\//.test(videoUrl || '')) throw new AppError(ERR.BAD_INPUT, 'Seedance 参考视频必须是公网可访问的 URL（请配置 STORAGE_PROVIDER=tos）');
      const content = [{ type: 'text', text: prompt }];
      for (const im of images) content.push({ type: 'image_url', image_url: { url: im.url }, role: 'reference_image' });
      content.push({ type: 'video_url', video_url: { url: videoUrl }, role: 'reference_video' });
      const body = { model: cfg.video.seedanceModel, content, omni_reference_task_type: 'edit', ratio: 'adaptive', duration: -1, resolution: resolution || cfg.video.finalResolution, generate_audio: false, watermark: false };
      if (seed !== undefined) body.seed = seed;
      return body;
    },
    async submit(req) {
      const body = this.buildBody(req);
      const r = await httpJson(`${base}/contents/generations/tasks`, { headers: H(), body, fetchImpl, label: 'Seedance', retries: 1 });
      if (!r?.id) throw new AppError(ERR.PROVIDER_ERROR, 'Seedance 未返回任务 ID');
      return { taskId: r.id };
    },
    async poll(taskId) {
      const j = await httpJson(`${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`, { method: 'GET', headers: H(), fetchImpl, label: 'Seedance' });
      const st = j.status;
      if (st === 'succeeded') return { status: 'succeeded', videoUrl: j.content?.video_url, lastFrameUrl: j.content?.last_frame_url, usage: j.usage, durationSec: j.duration, seed: j.seed };
      if (['failed', 'cancelled', 'expired'].includes(st)) {
        const code = j.error?.code || '';
        const err = new AppError(mapErrorCode(code, j.error?.message || '', 400), `Seedance 生成失败：${code} ${j.error?.message || st}`);
        return { status: 'failed', error: err };
      }
      return { status: st === 'queued' ? 'queued' : 'running' };
    },
    async cancel(taskId) { try { await httpJson(`${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE', headers: H(), fetchImpl, retries: 0 }); } catch (_) {} },
  };
}
