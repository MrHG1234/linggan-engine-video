// 可灵 Kling 4.0 omni-video（第二引擎，默认关闭 KLING_ENABLED=false）。
// 请求格式来自参考代码 build_payloads.py（官方文档整理，未实测）：
//   POST {base}/omni-video/kling-4.0  contents=[prompt, base_video(id=video_1), refer_image(id=image_N)…]
//   GET  {base}/tasks?task_ids={id}  status: submitted/processing/succeeded/failed; outputs[].url
// 鉴权：AccessKey/SecretKey 生成 JWT（HS256，iss=AK，exp=+30min，nbf=-5s）。
import { createHmac } from 'node:crypto';
import { httpJson, needKey, mapErrorCode } from '../http.js';
import { AppError, ERR } from '@lj/shared';

const b64u = (b) => Buffer.from(b).toString('base64url');
export function klingJwt(ak, sk, nowSec = Math.floor(Date.now() / 1000)) {
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify({ iss: ak, exp: nowSec + 1800, nbf: nowSec - 5 }));
  const sig = createHmac('sha256', sk).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export function makeKling(cfg, { fetchImpl = fetch } = {}) {
  const k = cfg.video.kling;
  const base = k.baseUrl.replace(/\/$/, '');
  const H = () => ({ Authorization: `Bearer ${klingJwt(needKey(k.accessKey, 'KLING_ACCESS_KEY'), needKey(k.secretKey, 'KLING_SECRET_KEY'))}` });
  return {
    name: 'kling',
    label: 'Kling 4.0',
    refLabel: (i) => `@image_${i + 1}`,
    videoLabel: '@video_1',
    maxRefSeconds: 30,
    estimateYuan: (sec, resolution = cfg.video.finalResolution) => sec * 2 * k.price * (resolution === '1080p' ? 1.5 : 1),
    refundRatioOnFailure: () => 1,
    buildBody({ prompt, videoUrl, images = [], resolution }) {
      const contents = [{ type: 'prompt', text: prompt.replace(/@视频1/g, '@video_1').replace(/@?图片(\d+)/g, '@image_$1') }, { type: 'base_video', url: videoUrl, id: 'video_1' }];
      images.forEach((im, i) => contents.push({ type: 'refer_image', url: im.url, id: `image_${i + 1}` }));
      return { contents, settings: { resolution: resolution === '480p' ? '720p' : resolution || cfg.video.finalResolution, aspect_ratio: 'adaptive' } };
    },
    async submit(req) {
      if (!cfg.video.klingEnabled) throw new AppError(ERR.PROVIDER_CONFIG, '可灵引擎未开启（KLING_ENABLED=false）');
      const r = await httpJson(`${base}/omni-video/kling-4.0`, { headers: H(), body: this.buildBody(req), fetchImpl, label: '可灵', retries: 1 });
      const taskId = r?.data?.task_id || r?.task_id || r?.id;
      if (!taskId) throw new AppError(ERR.PROVIDER_ERROR, '可灵未返回任务 ID');
      return { taskId };
    },
    async poll(taskId) {
      const r = await httpJson(`${base}/tasks?task_ids=${encodeURIComponent(taskId)}`, { method: 'GET', headers: H(), fetchImpl, label: '可灵' });
      const t = (r?.data?.tasks || r?.data || r?.tasks || [])[0] || r?.data || {};
      const st = t.status || t.task_status;
      if (st === 'succeeded' || st === 'succeed') return { status: 'succeeded', videoUrl: t.outputs?.[0]?.url || t.task_result?.videos?.[0]?.url };
      if (st === 'failed') return { status: 'failed', error: new AppError(mapErrorCode('', t.error_msg || t.task_status_msg || '', 400), `可灵生成失败：${t.error_msg || t.task_status_msg || ''}`) };
      return { status: st === 'submitted' ? 'queued' : 'running' };
    },
    async cancel() {},
  };
}
