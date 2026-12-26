// Provider 注册表：按配置实例化各类 provider。PROVIDER_MODE=mock 时全部为 mock。
import { makeOpenAICompatible } from './llm/openai-compatible.js';
import { makeMockLLM } from './llm/mock.js';
import { makeSeedance } from './video/seedance.js';
import { makeKling } from './video/kling.js';
import { makeHappyWan } from './video/happywan.js';
import { makeMockVideo } from './video/mock.js';
import { makeParaformer, makeVolcAsr, makeMockAsr } from './asr/index.js';
import { makeVolcTts, makeSeedAudioRef, makeAliyunTts, makeMockTts } from './tts/index.js';
import { makeSeedream, makeMockImage, makeLipsync, makeVolcPortrait, makeMockPortrait, makeModeration, makeFaceDetector, makeAudioSeparation, makeTextEraser, makeVoiceKind } from './misc/index.js';
import { makeStorage } from './storage/index.js';
import { makeRedfox } from './redfox/index.js';
import { AppError, ERR } from '@lj/shared';

export function makeProviders(cfg) {
  const pick = (kind, name, table) => {
    const f = table[name];
    if (!f) throw new AppError(ERR.PROVIDER_CONFIG, `未知的 ${kind} provider：${name}`);
    return f();
  };
  const qwen = () => makeOpenAICompatible({ baseUrl: cfg.llm.baseUrl, apiKey: cfg.llm.apiKey, keyName: 'DASHSCOPE_API_KEY', stallTimeoutMs: cfg.llm.stallTimeoutMs, label: '通义千问', providerName: 'qwen' });
  const llm = pick('LLM', cfg.llm.provider, { qwen, mock: () => makeMockLLM() });
  const vision = pick('视觉', cfg.vision.provider, {
    'qwen-vl': () => ({ ...qwen(), name: 'qwen-vl' }),
    'doubao-vision': () => makeOpenAICompatible({ baseUrl: cfg.ark.baseUrl, apiKey: cfg.ark.apiKey, keyName: 'ARK_API_KEY', label: '豆包视觉', providerName: 'doubao-vision' }),
    mock: () => makeMockLLM({ name: 'mock-vision' }),
  });
  const visionModel = cfg.vision.provider === 'doubao-vision' ? cfg.vision.doubaoModel : cfg.vision.model;
  const videoTable = { seedance: () => makeSeedance(cfg), kling: () => makeKling(cfg), happywan: () => makeHappyWan(cfg), mock: () => makeMockVideo(cfg) };
  const videoEngines = {};
  // happywan 只要配了专属域名就自动可用（不必写进 VIDEO_PROVIDERS），这样真人兜底随时能接上
  const hwReady = !!(cfg.video.happywan?.baseUrl && cfg.video.happywan?.apiKey);
  const wanted = [...new Set([...cfg.video.providers, ...(cfg.video.klingEnabled ? ['kling'] : []), ...(hwReady ? ['happywan'] : [])])];
  for (const n of wanted) videoEngines[n] = pick('视频', n, videoTable);
  const storage = makeStorage(cfg);
  return {
    llm, vision, visionModel, storage,
    video: { engines: videoEngines, primary: videoEngines[cfg.video.providers[0]] || Object.values(videoEngines)[0], get: (n) => videoEngines[n] },
    image: pick('图像', cfg.image.provider, { seedream: () => makeSeedream(cfg), mock: () => makeMockImage() }),
    asr: pick('ASR', cfg.asr.provider, { paraformer: () => makeParaformer(cfg), volc: () => makeVolcAsr(cfg), mock: () => makeMockAsr() }),
    tts: (() => {
      const t = pick('TTS', cfg.tts.provider, { volc: () => makeVolcTts(cfg), aliyun: () => makeAliyunTts(cfg), mock: () => makeMockTts(cfg) });
      // 照参考声音念稿子（人物有说话视频，D96）：真实走 Seed-Audio-1.5；模拟环境用模拟男声
      t.synthesizeRef = t.name === 'mock' ? ({ text, speed }) => t.synthesize({ text, voice: 'mock-male', speed }) : makeSeedAudioRef(cfg);
      return t;
    })(),
    lipsync: makeLipsync(cfg),
    portrait: pick('人像库', cfg.portrait.provider, { volc: () => makeVolcPortrait(cfg), mock: () => makeMockPortrait(cfg) }),
    moderation: makeModeration(cfg),
    audioSep: makeAudioSeparation(cfg),
    textEraser: makeTextEraser(cfg),
    voiceKind: makeVoiceKind(cfg),
    face: makeFaceDetector(cfg, vision, visionModel),
    // 红狐数据：抖音找对标 + 无水印下载的服务端主通道（没启用时为 null，照旧走客户端）
    redfox: cfg.benchmark?.provider === 'redfox' ? makeRedfox(cfg) : null,
  };
}
