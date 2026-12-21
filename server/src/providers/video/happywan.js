// 阿里云百炼 HappyWan（happywan / happywan-prime）：全能参考视频模型，走 DashScope 异步接口。
// 接口：POST {base}/api/v1/services/aigc/video-generation/video-synthesis  (X-DashScope-Async: enable)
//       GET  {base}/api/v1/tasks/{task_id}   → output.task_status / output.video_url
// 约束（据 infinite-canvas 实测）：
//   - 必须走业务空间专属域名 https://{WorkspaceId}.{region}.maas.aliyuncs.com，公共 dashscope 域名不支持
//   - resolution 只认 480P / 720P / 1080P（2K/4K 会被拒），本项默认 720P
//   - 参考素材走 input.media[]，每项 {type:'reference_video'|'reference_image', url}
//     ⚠️ type 不能写 'video'/'image'：上游只认 reference_video / reference_image /
//     reference_audio / first_frame / last_frame，写短名会被判 InvalidParameter「Unsupported media type」，
//     而且是在受理之后 200ms 内就 FAILED（拿到 task_id 也没用）。
//   - 首帧/尾帧（first_frame_url / last_frame_url）与参考素材互斥，本适配器只用 media，不碰首尾帧
//   - 时长 2~45 秒；-1 表示交给模型决定
//   - seed / prompt_extend 不传（HappyWan 的 parameters 里没有这两项）
//
// 为什么接它：Seedance 2.5 的 edit 会对含真人的参考视频返回
// InputVideoSensitiveContentDetected.PrivacyInformation（400），只要原片是真人出镜就无法生成。
// HappyWan 走全能参考路线，不触发这条拒收，作为真人素材的兜底引擎。
import { httpJson, needKey, mapErrorCode } from '../http.js';
import { AppError, ERR } from '@lj/shared';

const RES = ['480P', '720P', '1080P'];
/** 把任意写法的清晰度夹到 HappyWan 认识的档位 */
export function happyWanResolution(v, fallback = '720P') {
  const s = String(v || '').toUpperCase().trim();
  if (RES.includes(s)) return s;
  // 2K / 4K 这类按字母档写的：HappyWan 最高只到 1080P，一律收到 1080P
  const k = s.match(/^(\d+(?:\.\d+)?)\s*K$/);
  if (k) return Number(k[1]) >= 2 ? '1080P' : '720P';
  // 720p / 1080 / 4k 这类写法：取数字档
  const n = Number(s.replace(/[^\d.]/g, ''));
  if (Number.isFinite(n) && n > 0) {
    if (n >= 1080) return '1080P';
    if (n >= 720) return '720P';
    if (n >= 480) return '480P';
    if (n >= 360) return '480P'; // 360P/540P 这类：抬到最低可用档
  }
  return fallback;
}

export function makeHappyWan(cfg, { fetchImpl = fetch } = {}) {
  const hw = cfg.video.happywan || {};
  const base = String(hw.baseUrl || '').replace(/\/$/, '');
  const model = hw.model || 'happywan';
  const H = () => ({ Authorization: `Bearer ${needKey(hw.apiKey, 'DASHSCOPE_API_KEY')}` });
  const need = () => {
    if (!base) throw new AppError(ERR.PROVIDER_CONFIG, 'HappyWan 未配置：需要 DASHSCOPE_HAPPYWAN_BASE_URL（业务空间专属域名，形如 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com）');
    if (!hw.apiKey) throw new AppError(ERR.PROVIDER_CONFIG, 'HappyWan 未配置：需要 DASHSCOPE_API_KEY');
  };
  return {
    name: hw.name || 'happywan',
    label: hw.label || 'HappyWan',
    // 素材指代（D83）：HappyWan 与万相 3.0 同一形态（infinite-canvas dashscope_media.go），按万相 3.0 口径用
    // @视频1 / @图片N（图片、视频分开计数，序号 = media[] 里同类素材的顺序）；HAPPYWAN_REF_STYLE=plain 退回 D80 的「参考视频 / 参考图N」。
    refLabel: (i) => (hw.refStyle === 'plain' ? `参考图${i + 1}` : `@图片${i + 1}`),
    videoLabel: hw.refStyle === 'plain' ? '参考视频' : '@视频1',
    audioLabel: hw.refStyle === 'plain' ? '参考音频' : '@音频1',
    supportsSpeech: true, // 能按提示词让人物开口说指定的话、声音照参考视频（2026-12-18 实测）
    // 全能参考模型：开头用「参考@视频1」（画布常规写法），不用 Seedance 的「编辑@视频1」
    editOpen: '参考',
    // 发送前用来优化提示词的 skill（见 server/src/prompts/skills）
    promptSkill: 'wan3-prompt-optimizer',
    promptMode: '全能参考（reference_video + reference_image）做视频编辑：以母版视频为准，只替换草稿里写到的对象',
    supportsFirstFrame: true,
    maxRefSeconds: 45,
    /** 单价按「每秒 × 清晰度倍率」估：720P 为基准价 */
    estimateYuan: (sec, resolution = cfg.video.segmentResolution) => {
      const r = happyWanResolution(resolution);
      const mul = r === '1080P' ? 3 : r === '720P' ? 1.5 : 1;
      return sec * (hw.pricePerSec || 0.6) * mul;
    },
    refundRatioOnFailure: () => 1,
    buildBody({ prompt, videoUrl, images = [], audios = [], videos = [], resolution, durationSec, firstFrameUrl }) {
      need();
      let media;
      if (firstFrameUrl) {
        // 首帧续拍（片尾续拍，2026-12-17 实测）：首帧与参考素材互斥，只给首帧
        if (!/^https?:\/\//.test(firstFrameUrl)) throw new AppError(ERR.BAD_INPUT, 'HappyWan 首帧必须是公网可访问的 URL（请配置 STORAGE_PROVIDER=tos）');
        media = [{ type: 'first_frame', url: firstFrameUrl }];
      } else {
        if (!/^https?:\/\//.test(videoUrl || '')) throw new AppError(ERR.BAD_INPUT, 'HappyWan 参考视频必须是公网可访问的 URL（请配置 STORAGE_PROVIDER=tos）');
        media = [{ type: 'reference_video', url: videoUrl }];
        // 第二段起的参考视频（口播换人物：模特的说话视频 = @视频2，2026-12-19 真机：原片 + 说话视频两段同时发可以）
        for (const v of videos) {
          if (!v?.url) continue;
          if (!/^https?:\/\//.test(v.url)) throw new AppError(ERR.BAD_INPUT, 'HappyWan 参考视频必须是公网可访问的 URL（请配置 STORAGE_PROVIDER=tos）');
          media.push({ type: 'reference_video', url: v.url });
        }
        for (const im of images) if (im?.url) media.push({ type: 'reference_image', url: im.url });
        // 口播作品选了配音（2026-12-18）：配音作音色参考，提示词里写「人物音色参考@音频1」
        for (const au of audios) {
          if (!au?.url) continue;
          if (!/^https?:\/\//.test(au.url)) throw new AppError(ERR.BAD_INPUT, 'HappyWan 参考音频必须是公网可访问的 URL（请配置 STORAGE_PROVIDER=tos）');
          media.push({ type: 'reference_audio', url: au.url });
        }
      }
      const parameters = { resolution: happyWanResolution(resolution), ratio: 'adaptive', watermark: false };
      // 时长：给了就传（夹到 2~45），没给就交给模型（-1 表示省略 duration）
      const d = Number(durationSec);
      if (Number.isFinite(d) && d > 0) parameters.duration = Math.max(2, Math.min(45, Math.round(d)));
      return {
        model,
        input: { prompt, media },
        parameters,
      };
    },
    async submit(req) {
      const body = this.buildBody(req);
      const r = await httpJson(`${base}/api/v1/services/aigc/video-generation/video-synthesis`, {
        headers: { ...H(), 'X-DashScope-Async': 'enable' },
        body, fetchImpl, label: 'HappyWan', retries: 1,
      });
      const taskId = r?.output?.task_id || r?.task_id;
      if (!taskId) throw new AppError(ERR.PROVIDER_ERROR, 'HappyWan 未返回任务 ID');
      return { taskId };
    },
    async poll(taskId) {
      const r = await httpJson(`${base}/api/v1/tasks/${encodeURIComponent(taskId)}`, { method: 'GET', headers: H(), fetchImpl, label: 'HappyWan' });
      const o = r?.output || {};
      const st = String(o.task_status || r?.task_status || '').toUpperCase();
      if (st === 'SUCCEEDED' || st === 'SUCCESS' || st === 'COMPLETED') {
        const videoUrl = o.video_url || (o.results || []).map((x) => x?.url || x?.video_url).find(Boolean);
        if (!videoUrl) return { status: 'failed', error: new AppError(ERR.PROVIDER_ERROR, 'HappyWan 任务完成但没有返回视频地址') };
        return { status: 'succeeded', videoUrl, usage: o.usage || null, durationSec: o.duration };
      }
      if (['FAILED', 'CANCELED', 'CANCELLED', 'UNKNOWN'].includes(st)) {
        const code = o.code || r?.code || '';
        const msg = o.message || r?.message || st;
        const err = new AppError(mapErrorCode(code, msg, 400), `HappyWan 生成失败：${code} ${msg}`);
        return { status: 'failed', error: err };
      }
      return { status: st === 'PENDING' || st === 'QUEUED' ? 'queued' : 'running' };
    },
    async cancel(taskId) {
      try { await httpJson(`${base}/api/v1/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE', headers: H(), fetchImpl, retries: 0 }); } catch (_) {}
    },
  };
}
