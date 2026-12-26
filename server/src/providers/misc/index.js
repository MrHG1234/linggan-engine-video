// 图像（定妆图）、对口型、人像库、审核、人脸检测。
import { httpJson, needKey, fetchBuffer } from '../http.js';
import { makeVolcOpenApi } from './volc-openapi.js';
import { AppError, ERR, findTaboo, parseJson } from '@lj/shared';
import { composeImages } from '@lj/media';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// —— 图像编辑：Seedream（方舟 images/generations，参考图数组）——
export function makeSeedream(cfg, { fetchImpl = fetch } = {}) {
  return {
    name: 'seedream',
    async edit({ prompt, images = [], size = '1440x2560' }) {
      const call = (extra) => httpJson(`${cfg.ark.baseUrl.replace(/\/$/, '')}/images/generations`, {
        headers: { Authorization: `Bearer ${needKey(cfg.ark.apiKey, 'ARK_API_KEY')}` }, fetchImpl, label: 'Seedream', timeoutMs: 180000,
        body: { model: cfg.image.model, prompt, image: images.map((i) => i.url || i), size, response_format: 'url', watermark: false, ...extra },
      });
      let r;
      // sequential_image_generation 只有 Seedream 4.x 认；配的是更早的版本会 400 InvalidParameter（12-18 真机）→ 去掉这个参数再请求一次
      try { r = await call({ sequential_image_generation: 'disabled' }); }
      catch (e) { if (!/sequential_image_generation/.test(String(e?.message || ''))) throw e; r = await call({}); }
      const url = r?.data?.[0]?.url;
      if (!url) throw new AppError(ERR.PROVIDER_ERROR, 'Seedream 未返回图片');
      return { buffer: await fetchBuffer(url, { fetchImpl }), format: 'jpg', cost: { provider: 'seedream', model: cfg.image.model, yuan: 0.25 } };
    },
  };
}
export function makeMockImage() {
  return {
    name: 'mock',
    async edit({ localFiles = [] }) {
      const out = join(tmpdir(), `lj-look-${randomUUID()}.jpg`);
      await composeImages(localFiles.slice(0, 3), out);
      return { buffer: readFileSync(out), format: 'jpg', cost: { provider: 'mock', model: 'mock', yuan: 0.25 } }; // 模拟与真实同价
    },
  };
}

// —— 火山 AI MediaKit 公共：提交 → （同步直接给结果 | 异步轮询 /api/v1/tasks/{id}）——
const mediakitBase = (cfg) => String(cfg.mediakit?.baseUrl || 'https://mediakit.cn-beijing.volces.com').trim().replace(/\/$/, '');
/** 返回体可能把字段包在 data 里：摊平成一层（外层优先被 data 里的同名字段覆盖不影响判断） */
const unwrapMk = (r) => (r && typeof r === 'object' && r.data && typeof r.data === 'object' ? { ...r, ...r.data } : r);
const MK_DONE = new Set(['completed', 'succeeded', 'success', 'done']);
const MK_FAIL = new Set(['failed', 'error', 'canceled', 'cancelled', 'expired']);
/**
 * 提交任务并拿到结果：extract(r) 能直接取到结果地址就当同步返回；否则按 task_id 轮询到完成。
 * 返回 { r, url }。失败 / 超时 / 没拿到地址一律抛 PROVIDER_ERROR。
 */
async function runMediakitJob({ cfg, fetchImpl, path, body, extract, label, pollMs, timeoutMs, sleep }) {
  const base = mediakitBase(cfg);
  const headers = { Authorization: `Bearer ${needKey(cfg.mediakit?.apiKey, 'MEDIAKIT_API_KEY')}` };
  const failMsg = (r) => r?.error?.message || (typeof r?.error === 'string' ? r.error : '') || r?.message || r?.fail_reason || r?.error_message || '未知原因';
  const first = unwrapMk(await httpJson(`${base}${path}`, { headers, body, fetchImpl, label, timeoutMs: 120e3 }));
  const direct = extract(first);
  if (direct) return { r: first, url: direct };
  const st0 = String(first?.status || '').toLowerCase();
  if (MK_FAIL.has(st0)) throw new AppError(ERR.PROVIDER_ERROR, `${label}失败：${failMsg(first)}`);
  const taskId = first?.task_id || first?.id;
  if (!taskId) throw new AppError(ERR.PROVIDER_ERROR, `${label}没有返回任务编号`);
  const deadline = Date.now() + timeoutMs;
  let miss = 0;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    let r;
    // 查进度时网络抖一下不算失败（任务还在那边跑着），连着 6 次都查不到才算
    try { r = unwrapMk(await httpJson(`${base}/api/v1/tasks/${encodeURIComponent(taskId)}`, { method: 'GET', headers, fetchImpl, label, timeoutMs: 60e3 })); miss = 0; }
    catch (e) { if (++miss >= 6) throw e; continue; }
    const st = String(r?.status || '').toLowerCase();
    if (MK_FAIL.has(st)) throw new AppError(ERR.PROVIDER_ERROR, `${label}失败：${failMsg(r)}`);
    if (MK_DONE.has(st)) {
      const url = extract(r);
      if (!url) throw new AppError(ERR.PROVIDER_ERROR, `${label}已完成但没有返回结果地址`);
      return { r, url };
    }
  }
  throw new AppError(ERR.PROVIDER_ERROR, `${label}超时（${Math.round(timeoutMs / 1000)} 秒）`);
}

// —— 擦掉参考视频里的字（2026-12-25，D107）——
/**
 * 火山「字幕擦除精细化版」：只擦字、把字后面的画面补回来（原来的 ffmpeg delogo 会留一条糊带，视频模型会照着把糊带画出来）。
 * erase({ url, boxes:[{x,y,w,h}] 0~1 | segments:[{start,end,boxes}], out, durationSec }) → { file, cost }；没启用时 enabled=false，由调用方退回 delogo。
 */
export function makeTextEraser(cfg, { fetchImpl = fetch, pollMs = 5000, timeoutMs = 25 * 60e3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const conf = cfg.textErase || {};
  if (conf.provider !== 'volc-mediakit') return { name: conf.provider || 'local', enabled: false, reason: '用本地擦字', pricePerMin: 0 };
  if (!cfg.mediakit?.apiKey) return { name: 'volc-mediakit', enabled: false, reason: '未配置 MEDIAKIT_API_KEY', pricePerMin: 0 };
  const pricePerMin = conf.pricePerMin ?? 1;
  const c4 = (x) => Math.round(Math.max(0, Math.min(1, Number(x) || 0)) * 10000) / 10000;
  return {
    name: 'volc-mediakit', enabled: true, pricePerMin,
    async erase({ url, boxes = [], segments = null, out, durationSec = 0 }) {
      const locOf = (list) => (list || []).slice(0, 20).map((b) => ({ top_left_x: c4(b.x), top_left_y: c4(b.y), bottom_right_x: c4(b.x + b.w), bottom_right_y: c4(b.y + b.h) })).filter((b) => b.bottom_right_x > b.top_left_x && b.bottom_right_y > b.top_left_y);
      const loc = locOf(boxes);
      const timed = (segments || []).map((s) => ({ start_time: s.start, end_time: s.end, erase_ratio_location: locOf(s.boxes) })).filter((s) => s.erase_ratio_location.length);
      const { url: got } = await runMediakitJob({
        cfg, fetchImpl, path: '/api/v1/tools/erase-video-subtitle-pro', label: '擦掉原片的字', pollMs, timeoutMs, sleep,
        body: { video_url: url, mode: 'Text', ...(timed.length ? { time_segment_filter: { mode: 'selected', segments: timed } } : loc.length ? { erase_ratio_location: loc } : {}), output_encode_mode: 'Quality', output_format: 'mp4' },
        extract: (r) => r?.video_url || r?.result?.video_url || '',
      });
      writeFileSync(out, await fetchBuffer(got, { fetchImpl }));
      return { file: out, cost: { provider: 'volc-mediakit', model: 'erase-video-subtitle-pro', yuan: (Math.max(0, Number(durationSec) || 0) / 60) * pricePerMin } };
    },
  };
}

// —— 听声音：是在说话还是在唱歌（2026-12-25，D107）——
export const VOICE_KIND_PROMPT = '只听声音，不要猜画面。判断这段音频里的人声属于哪一种：speech=有人在说话、念白、朗诵或旁白（哪怕配着音乐、念的是诗词文案，只要没有按旋律唱）；song=人声是按旋律唱出来的歌（包括说唱）；none=没有清楚的人声，只有音乐或音效。同时有说话和背景歌曲时，以清楚的说话声为准，算 speech。再听说话的人是男是女（两个人以上、听不出来填空）。只输出 JSON：{"voice":"speech|song|none","gender":"男|女|","confidence":0.0,"reason":"20 字以内"}';
/** judge({ file }) → { voice, confidence, reason, cost }；没启用 enabled=false（退回按文字判断） */
export function makeVoiceKind(cfg, { fetchImpl = fetch } = {}) {
  const conf = cfg.voiceKind || {};
  if (conf.provider !== 'qwen-omni' || !cfg.llm?.apiKey) return { name: conf.provider || 'none', enabled: false };
  return {
    name: 'qwen-omni', enabled: true,
    async judge({ file }) {
      const r = await fetchImpl(`${String(cfg.llm.baseUrl).replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', signal: AbortSignal.timeout(60e3), headers: { Authorization: `Bearer ${cfg.llm.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: conf.model, modalities: ['text'], stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: `data:;base64,${readFileSync(file).toString('base64')}`, format: 'mp3' } }, { type: 'text', text: VOICE_KIND_PROMPT }] }] }),
      });
      const raw = await r.text();
      if (!r.ok) throw new AppError(ERR.PROVIDER_ERROR, `听声音判断失败（${r.status}）：${raw.slice(0, 200)}`);
      let text = '', usage = null;
      for (const l of raw.split('\n')) {
        if (!l.startsWith('data:')) continue;
        const d = l.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        try { const x = JSON.parse(d); text += x.choices?.[0]?.delta?.content || ''; usage = x.usage || usage; } catch (_) {}
      }
      const data = parseJson(text);
      const voice = ['speech', 'song', 'none'].includes(data?.voice) ? data.voice : '';
      if (!voice) throw new AppError(ERR.PROVIDER_ERROR, '听声音判断没有给出结果');
      // 一次几百个 token，约 0.1~0.3 分钱；按 0.003 元记
      return { voice, gender: ['男', '女'].includes(data.gender) ? data.gender : '', confidence: Math.max(0, Math.min(1, Number(data.confidence) || 0)), reason: String(data.reason || '').slice(0, 40), cost: { provider: 'qwen', model: conf.model, yuan: 0.003, usage: { inTok: usage?.prompt_tokens || 0, outTok: usage?.completion_tokens || 0 } } };
    },
  };
}

// —— 对口型（可替换步骤）——
export function makeLipsync(cfg, { fetchImpl = fetch, pollMs = 5000, timeoutMs = 5 * 60e3, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const p = cfg.lipsync.provider;
  const price = cfg.lipsync.pricePerSec ?? 0.0167;
  if (p === 'none') return { name: p, enabled: false, pricePerSec: 0, async sync({ videoUrl }) { return { videoUrl, cost: { provider: p, yuan: 0 } }; } };
  // mock：画面直通（本地没有对口型能力），按真实同价模拟成本，流程与真实一致
  if (p === 'mock') return { name: p, enabled: true, pricePerSec: price, async sync({ videoUrl, durationSec = 5 }) { return { videoUrl, cost: { provider: p, yuan: durationSec * price } }; } };
  if (p === 'volc-mediakit') {
    // 火山 AI MediaKit 视频口型同步（异步：提交 task_id → 轮询 /api/v1/tasks/{id}；偶尔同步直接返回 video_url 也兼容）
    return { name: p, enabled: true, pricePerSec: price, async sync({ videoUrl, audioUrl, durationSec = 10 }) {
      const { url } = await runMediakitJob({
        cfg, fetchImpl, path: '/api/v1/tools/lip-sync', body: { video_url: videoUrl, audio_url: audioUrl }, label: '对口型', pollMs, timeoutMs, sleep,
        extract: (r) => r?.video_url || r?.result?.video_url || r?.data?.video_url || '',
      });
      return { videoUrl: url, cost: { provider: p, yuan: durationSec * price } };
    } };
  }
  if (p === 'kling') {
    return { name: p, enabled: true, pricePerSec: 0.1, async sync() { throw new AppError(ERR.NOT_IMPLEMENTED, '可灵对口型待接入（接口与 Kling 4.0 同一鉴权，见 providers/video/kling.js）'); } };
  }
  throw new AppError(ERR.PROVIDER_CONFIG, `未知的 LIPSYNC_PROVIDER：${p}`);
}

// —— 人像库（火山私域人像库 + 活体认证）——
// 流程：CreateVisualValidateSession（H5 活体）→ 认证通过 → CreateAssetGroup → CreateAsset（asset://）→ 状态 Active 后可用。
export function makeVolcPortrait(cfg, opts) {
  const api = makeVolcOpenApi(cfg, opts);
  return {
    name: 'volc',
    libraryEnabled: cfg.portrait.libraryEnabled,
    async createLivenessSession({ name }) {
      const r = await api.call('CreateVisualValidateSession', { Name: name });
      return { sessionId: r?.SessionId || r?.Id, url: r?.H5Url || r?.Url };
    },
    async getLivenessResult({ sessionId }) {
      const r = await api.call('GetVisualValidateSession', { SessionId: sessionId });
      return { status: /success|pass/i.test(r?.Status || '') ? 'passed' : /fail/i.test(r?.Status || '') ? 'failed' : 'pending', groupId: r?.AssetGroupId };
    },
    async createGroup({ name, kind, sessionId }) {
      const r = await api.call('CreateAssetGroup', { Name: name, GroupType: kind === 'virtual' ? 'Virtual' : 'RealPerson', ...(sessionId ? { VisualValidateSessionId: sessionId } : {}) });
      return { groupId: r?.Id || r?.AssetGroupId };
    },
    async createAsset({ groupId, url, name }) {
      const r = await api.call('CreateAsset', { AssetGroupId: groupId, Name: name, Url: url, AssetType: 'Image' });
      return { assetId: r?.Id || r?.AssetId };
    },
    async getAsset({ assetId }) {
      const r = await api.call('GetAsset', { Id: assetId });
      return { status: r?.Status === 'Active' ? 'active' : /fail/i.test(r?.Status || '') ? 'failed' : 'processing', error: r?.FailReason };
    },
  };
}
export function makeMockPortrait(cfg) {
  const passed = new Set();
  return {
    name: 'mock',
    libraryEnabled: true,
    async createLivenessSession() { const id = `mockliv_${randomUUID().slice(0, 8)}`; return { sessionId: id, url: `${cfg.publicUrl}/api/mock/liveness/${id}` }; },
    markPassed(id) { passed.add(id); },
    async getLivenessResult({ sessionId }) { return { status: passed.has(sessionId) ? 'passed' : 'pending' }; },
    async createGroup() { return { groupId: `mockgrp_${randomUUID().slice(0, 8)}` }; },
    async createAsset() { return { assetId: `mockasset_${randomUUID().slice(0, 10)}` }; },
    async getAsset() { return { status: 'active' }; },
  };
}

// —— 审核钩子 ——
const SENSITIVE = ['微信号', 'vx', 'VX', '加微', '二维码', '淘宝', '拼多多', '赌', '色情', '代开发票', '刷单'];
export function makeModeration(cfg) {
  return {
    name: cfg.moderation.provider,
    async checkText(text, { extra = [] } = {}) {
      const ad = findTaboo(text, extra);
      const sens = SENSITIVE.filter((w) => String(text).includes(w));
      return { pass: !ad.length && !sens.length, adLaw: ad, sensitive: sens };
    },
    async checkImage() { return { pass: true }; },
  };
}

// —— 人脸检测（打码用）：视觉模型返回人脸框（归一化坐标）——
export function makeFaceDetector(cfg, vision, visionModel) {
  return {
    name: cfg.vision.faceDetector,
    async detect(imageUrl, meta = {}) {
      const r = await vision.chat({ task: 'faceDetect', model: visionModel, json: true, meta,
        system: '你是人脸检测器。找出图中所有人脸（含侧脸、半遮挡），输出每张人脸的外接框，坐标为相对图片宽高的 0~1 小数。只输出 JSON：{"faces":[{"x":0.0,"y":0.0,"w":0.0,"h":0.0,"confidence":0.0}]}，没有人脸输出 {"faces":[]}。',
        user: '请检测人脸。', images: [{ url: imageUrl, label: '待检测图片' }] });
      const faces = (r.data?.faces || []).filter((f) => f && f.w > 0 && f.h > 0).map((f) => ({ x: +f.x, y: +f.y, w: +f.w, h: +f.h, confidence: +f.confidence || 0.5 }));
      return { faces, cost: r.cost };
    },
  };
}

// —— 原片背景音乐分离（补充说明 2 §5.5：能分离就保留原片 BGM，不可行时用节奏相近的可商用音乐）——
// none：不分离（真实默认，接入真实分离服务前一律走「节奏相近的可商用音乐」）；mock：用声道相减模拟分离（仅本地演示）
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 火山方舟「音频分轨」请求体（只在这里拼，联调时只改这一处）。
 * 依据：方舟「音频生成 API」POST /api/v3/contents/generations（同步返回产物），
 * 音频分轨 = 1 段音频 + 文本提示词 → content.audios[] 多轨（type: speaker/sfx/bgm/composite）。
 * 公开文档只给了 text 输入的完整示例，音频输入 item 的形状按同族接口（video_url/image_url）推定；role=separate_audio 标明这段音频是要分轨的。
 * 备份通道：真实默认走 volc-mediakit（separate-voice），这里只在 AUDIO_SEPARATION_PROVIDER=ark-audio 时使用。
 */
export function buildArkSepBody({ url, model = 'doubao-seed-audio-1-5-261128' }) {
  return {
    model,
    content: [
      // TODO(联调核对)：音频输入 item 的 type/字段名（按 video_url / image_url 的形状推定，未核实）
      { type: 'audio_url', audio_url: { url }, role: 'separate_audio' },
      { type: 'text', text: '请把这段音频分轨：所有人声和说话声一轨，所有背景音乐一轨，非音乐类音效一轨。' },
    ],
    output_format: 'wav',                              // TODO(联调核对)：分轨产物格式是否支持 wav/mp3，默认 wav
  };
}

/**
 * 解析方舟音频分轨的结果 → { status, url?, taskId?, error? }。
 * 同步接口直接返回 content.audios[]。选轨规则（R9-6 M-1，宁缺毋滥）：
 *   1. 先排除不能当伴奏的轨：type 属于 composite/mix/mixed/original/speaker/vocal(s)/voice/speech，
 *      或 description 里有「人声 / 说话 / 口播 / 原音 / 原声 / 混合 / vocal / speech / voice / mix」；
 *   2. 在剩下的轨里先找 type==='bgm'，再找 description/type 里带「背景 / 伴奏 / bgm / music / accompaniment」的；
 *   3. 还没找到时，只有「剩下的轨每一条都有非空 type」才兜底取第一条；任何一条没有 type 就不兜底（判失败）。
 * 只有一条轨也判失败（说明没分开，很可能还是原音轨）。
 * TODO(联调核对)：track 的 type 取值与 description 文案（来源：AI MediaKit 文档提到 speaker/sfx/bgm/composite，未实测）
 */
export function parseArkSepResult(json) {
  if (!json || typeof json !== 'object') return { status: 'failed', error: '返回为空' };
  if (json.error) return { status: 'failed', error: json.error.message || json.error.code || '返回错误' };
  const audios = Array.isArray(json.content?.audios) ? json.content.audios : [];
  if (audios.length) {
    const typeOf = (x) => String(x?.type || '').trim().toLowerCase();
    const descOf = (x) => String(x?.description || '');
    const NOT_BGM_TYPE = new Set(['composite', 'mix', 'mixed', 'original', 'speaker', 'vocal', 'vocals', 'voice', 'speech']);
    const NOT_BGM_DESC = /人声|说话|口播|原音|原声|混合|vocal|speech|voice|mix/i;
    const BGM_DESC = /背景|伴奏|bgm|music|accompaniment/i;
    const usable = audios.filter((x) => x?.url && !NOT_BGM_TYPE.has(typeOf(x)) && !NOT_BGM_DESC.test(descOf(x)));
    let pick = usable.find((x) => typeOf(x) === 'bgm') || usable.find((x) => BGM_DESC.test(`${descOf(x)} ${typeOf(x)}`));
    if (!pick && usable.length && usable.every((x) => typeOf(x))) pick = usable[0];
    if (pick?.url && audios.length > 1) return { status: 'succeeded', url: pick.url };
    return { status: 'failed', error: '没有返回伴奏轨' };
  }
  if (json.task_id || json.id) return { status: 'running', taskId: json.task_id || json.id };
  return { status: 'failed', error: '没有返回音频' };
}

/** 自建分轨服务（ARCHITECTURE 里的协议）的结果解析 */
export function parseHttpSepResult(json) {
  if (!json || typeof json !== 'object') return { status: 'failed', error: '返回为空' };
  const st = String(json.status || '').toLowerCase();
  if (json.error) return { status: 'failed', error: typeof json.error === 'string' ? json.error : json.error.message || '返回错误' };
  if (st === 'failed') return { status: 'failed', error: '分轨失败' };
  if (st === 'succeeded' && json.accompaniment_url) return { status: 'succeeded', url: json.accompaniment_url };
  if (json.task_id) return { status: 'running', taskId: json.task_id };
  if (st === 'running' || st === 'queued') return { status: 'running' };
  return { status: 'failed', error: '没有返回伴奏地址' };
}

/**
 * 原片音乐分轨（2026-12-08 拍板 P3）：成片 = 新配音 + 分离出的原片 BGM；分不出来才用节奏相近的音乐。
 * 统一返回 { name, enabled, reason?, separate({ url, file, out, durationSec }) → { file, cost } }。
 * 注意：只有 enabled=false 时才走「节奏相近的音乐」回退；enabled 的分支拿不到伴奏一律抛错（由 analyze 接住回退），
 * 任何分支都不会把原片音轨当背景音乐。
 */
export function makeAudioSeparation(cfg, { fetchImpl = fetch, pollMs = 5000, timeoutMs = 5 * 60e3, sleep = sleepMs } = {}) {
  const conf = cfg.audioSep || {};
  const provider = conf.provider || 'none';
  const model = conf.model || 'doubao-seed-audio-1-5-261128';
  const endpoint = String(conf.endpoint || '').trim().replace(/\/$/, '');
  const pricePerMin = Number(conf.pricePerMin) || 0;
  const costOf = (durationSec) => ({ provider, model, yuan: (Math.max(0, Number(durationSec) || 0) / 60) * pricePerMin });
  const writeOut = async (url, out) => {
    const buf = await fetchBuffer(url, { fetchImpl });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, buf);
    return out;
  };
  /** 提交 → 同步拿结果 / 异步轮询（http 和 ark-audio 共用） */
  const runJob = async ({ post, headers, body, parse, label }) => {
    const first = await httpJson(post, { headers, body, fetchImpl, label, timeoutMs: 120e3 });
    let st = parse(first);
    if (st.status === 'succeeded' && st.url) return st.url;
    if (st.status === 'failed' || st.error) throw new AppError(ERR.PROVIDER_ERROR, `${label}失败：${st.error || '未知原因'}`);
    if (!st.taskId) throw new AppError(ERR.PROVIDER_ERROR, `${label}没有返回任务或伴奏`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(pollMs);
      const r = await httpJson(`${post}/${encodeURIComponent(st.taskId)}`, { method: 'GET', headers, fetchImpl, label, timeoutMs: 60e3 });
      st = parse(r);
      if (st.status === 'succeeded' && st.url) return st.url;
      if (st.status === 'failed' || st.error) throw new AppError(ERR.PROVIDER_ERROR, `${label}失败：${st.error || '未知原因'}`);
      if (!st.taskId && st.status !== 'running') throw new AppError(ERR.PROVIDER_ERROR, `${label}状态异常`);
    }
    throw new AppError(ERR.PROVIDER_ERROR, `${label}超时（${Math.round(timeoutMs / 1000)} 秒）`);
  };

  if (provider === 'none') return { name: 'none', enabled: false, reason: '未启用', async separate() { return null; } };

  if (provider === 'mock') {
    return {
      name: 'mock', enabled: true,
      async separate({ file, out, durationSec }) {
        const { centerCancel } = await import('@lj/media');
        await centerCancel(file, out);
        return { file: out, cost: costOf(durationSec) };
      },
    };
  }

  if (provider === 'volc-mediakit') {
    // 火山 AI MediaKit 人声分离（separate-voice，可直接传原片视频）：异步 task，轮询取「背景音乐轨」
    if (!cfg.mediakit?.apiKey) return { name: 'volc-mediakit', enabled: false, reason: '未配置 MEDIAKIT_API_KEY', async separate() { return null; } };
    const AUDIO_EXT = /\.(mp3|m4a|wav|aac|flac|ogg|opus)$/i;
    const pathOf = (u) => { try { return new URL(u).pathname; } catch { return String(u).split(/[?#]/)[0]; } };
    return {
      name: 'volc-mediakit', enabled: true,
      async separate({ url, out, durationSec }) {
        const input = AUDIO_EXT.test(pathOf(url)) ? { audio_url: url } : { video_url: url };
        const { url: got } = await runMediakitJob({
          cfg, fetchImpl, path: '/api/v1/tools/separate-voice', body: { ...input, scene: 'Narrate', output_format: 'm4a' }, label: '音乐分轨', pollMs, timeoutMs, sleep,
          extract: (r) => r?.music_audio_url || r?.background_audio_url || r?.result?.music_audio_url || r?.result?.background_audio_url || '',
        });
        await writeOut(got, out);
        return { file: out, cost: { provider: 'volc-mediakit', model: 'separate-voice', yuan: (Math.max(0, Number(durationSec) || 0) / 60) * pricePerMin } };
      },
    };
  }

  if (provider === 'http') {
    if (!endpoint) return { name: 'http', enabled: false, reason: '分轨服务地址未配置', async separate() { return null; } };
    return {
      name: 'http', enabled: true,
      async separate({ url, out, durationSec }) {
        const headers = conf.token ? { Authorization: `Bearer ${conf.token}` } : {};
        const got = await runJob({ post: endpoint, headers, body: { audio_url: url, stem: 'accompaniment' }, parse: parseHttpSepResult, label: '分轨服务' });
        await writeOut(got, out);
        return { file: out, cost: costOf(durationSec) };
      },
    };
  }

  if (provider === 'ark-audio') {
    if (!endpoint) return { name: 'ark-audio', enabled: false, reason: '分轨服务地址未配置', async separate() { return null; } };
    return {
      name: 'ark-audio', enabled: true,
      async separate({ url, out, durationSec }) {
        const headers = { Authorization: `Bearer ${needKey(cfg.ark?.apiKey, 'ARK_API_KEY')}` };
        const got = await runJob({ post: endpoint, headers, body: buildArkSepBody({ url, model }), parse: parseArkSepResult, label: '音频分轨' });
        await writeOut(got, out);
        return { file: out, cost: costOf(durationSec) };
      },
    };
  }

  throw new AppError(ERR.PROVIDER_CONFIG, `未知的 AUDIO_SEPARATION_PROVIDER：${provider}`);
}
