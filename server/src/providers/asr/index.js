// ASR（带字级时间戳），统一输出 { sentences:[{start,end,text,words:[{w,s,e}]}] }（秒）。
// paraformer：DashScope 录音文件识别（异步）；volc：火山大模型录音文件识别；mock：按 meta 生成。
import { httpJson, needKey } from '../http.js';
import { AppError, ERR, sleep } from '@lj/shared';
import { randomUUID } from 'node:crypto';

export function normalizeParaformer(json) {
  const t = json?.transcripts?.[0] || {};
  return (t.sentences || []).map((s) => ({
    start: s.begin_time / 1000, end: s.end_time / 1000, text: s.text || '',
    words: (s.words || []).map((w) => ({ w: (w.text || '') + (w.punctuation || ''), s: w.begin_time / 1000, e: w.end_time / 1000 })),
  }));
}
// 阿里云 Paraformer 对纯配乐 / 无人声（含分轨后的干净伴奏检查）会把子任务标成 FAILED，
// 错误码 SUCCESS_WITH_NO_VALID_FRAGMENT（VAD 没检测到有效语音）或 ASR_RESPONSE_HAVE_NO_WORDS（识别结果为空）。
// 这不是接口故障，按「没有口播」正常返回空句子，后面的流程按无口播展示类视频继续。
const NO_SPEECH_CODES = ['SUCCESS_WITH_NO_VALID_FRAGMENT', 'ASR_RESPONSE_HAVE_NO_WORDS'];
export function isNoSpeechResult(...objs) {
  return objs.some((o) => o && typeof o === 'object' && NO_SPEECH_CODES.some((c) => String(o.code || '') === c || String(o.message || '').includes(c)
    || String(o.code || '').includes(c)));
}

export function normalizeVolcAsr(json) {
  return (json?.result?.utterances || []).map((u) => ({
    start: u.start_time / 1000, end: u.end_time / 1000, text: u.text || '',
    words: (u.words || []).map((w) => ({ w: w.text, s: w.start_time / 1000, e: w.end_time / 1000 })),
  }));
}

export function makeParaformer(cfg, { fetchImpl = fetch } = {}) {
  const H = () => ({ Authorization: `Bearer ${needKey(cfg.llm.apiKey, 'DASHSCOPE_API_KEY')}` });
  return {
    name: 'paraformer',
    async transcribe({ url, durationSec = 60 }) {
      const sub = await httpJson('https://dashscope.aliyuncs.com/api/v1/services/audio/asr/transcription', {
        headers: { ...H(), 'X-DashScope-Async': 'enable' }, fetchImpl, label: 'Paraformer',
        body: { model: cfg.asr.paraformerModel, input: { file_urls: [url] }, parameters: { language_hints: ['zh', 'en'], disfluency_removal_enabled: false } },
      });
      const taskId = sub?.output?.task_id;
      if (!taskId) throw new AppError(ERR.PROVIDER_ERROR, 'Paraformer 未返回任务 ID');
      for (let i = 0; i < 180; i++) {
        await sleep(i < 5 ? 2000 : 5000);
        const r = await httpJson(`https://dashscope.aliyuncs.com/api/v1/tasks/${taskId}`, { method: 'GET', headers: H(), fetchImpl, label: 'Paraformer' });
        const st = r?.output?.task_status;
        const cost = () => ({ provider: 'paraformer', model: cfg.asr.paraformerModel, yuan: (durationSec / 3600) * 0.288 });
        if (st === 'SUCCEEDED') {
          const res = r.output.results?.[0];
          if (res?.subtask_status === 'FAILED') {
            if (isNoSpeechResult(res, r.output)) return { sentences: [], cost: cost() };
            throw new AppError(ERR.PROVIDER_ERROR, `转写失败：${res.message || res.code || ''}`);
          }
          // 没有结果地址、但明确是「没有有效人声」时同样按空口播处理
          if (!res?.transcription_url && isNoSpeechResult(res, r.output)) return { sentences: [], cost: cost() };
          const j = await httpJson(res.transcription_url, { method: 'GET', fetchImpl, label: 'Paraformer' });
          return { sentences: normalizeParaformer(j), cost: cost() };
        }
        if (st === 'FAILED') {
          if (isNoSpeechResult(r.output, r.output?.results?.[0])) return { sentences: [], cost: cost() };
          throw new AppError(ERR.PROVIDER_ERROR, `转写失败：${r.output?.message || ''}`);
        }
      }
      throw new AppError(ERR.TIMEOUT, '转写超时', { retryable: true });
    },
  };
}

export function makeVolcAsr(cfg, { fetchImpl = fetch } = {}) {
  const H = (rid) => ({ 'X-Api-App-Key': needKey(cfg.asr.volcAppId, 'VOLC_SPEECH_APPID'), 'X-Api-Access-Key': needKey(cfg.asr.volcToken, 'VOLC_SPEECH_TOKEN'), 'X-Api-Resource-Id': 'volc.bigasr.auc', 'X-Api-Request-Id': rid, 'X-Api-Sequence': '-1' });
  return {
    name: 'volc',
    async transcribe({ url, durationSec = 60 }) {
      const rid = randomUUID();
      await httpJson('https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit', { headers: H(rid), fetchImpl, label: '火山 ASR',
        body: { user: { uid: 'lingjing' }, audio: { url, format: 'mp4' }, request: { model_name: 'bigmodel', enable_itn: true, enable_punc: true, show_utterances: true } } });
      for (let i = 0; i < 180; i++) {
        await sleep(i < 5 ? 2000 : 5000);
        const r = await httpJson('https://openspeech.bytedance.com/api/v3/auc/bigmodel/query', { headers: H(rid), body: {}, fetchImpl, label: '火山 ASR' });
        if (r?.result?.utterances) return { sentences: normalizeVolcAsr(r), cost: { provider: 'volc-asr', model: 'bigmodel', yuan: (durationSec / 3600) * 2.3 } };
      }
      throw new AppError(ERR.TIMEOUT, '转写超时', { retryable: true });
    },
  };
}

export function makeMockAsr() {
  return {
    name: 'mock',
    async transcribe({ meta = {} }) {
      // 分轨后的残留人声检查（analyze 的 bgm 步骤）：mock 默认「没有残留」；
      // MOCK_BGM_VOCAL_RESIDUE=1 时照常返回口播，用来验证「残留人声 → 回退相近音乐」这条路径
      if (meta.purpose === 'bgmCheck' && process.env.MOCK_BGM_VOCAL_RESIDUE !== '1') {
        const total0 = meta.durationSec || 0;
        return { sentences: [], cost: { provider: 'mock', model: 'mock', yuan: (total0 / 3600) * 0.288 } };
      }
      const lines = meta.lines || ['你是不是也一直挑不到合适的手镯', '今天教你三秒看出好坏', '先看颜色要均匀通透', '再看上手效果显不显白', '喜欢的话点个关注不迷路'];
      const shots = meta.shots || [];
      const total = meta.durationSec || shots.at(-1)?.end || lines.length * 2.4;
      const step = total / lines.length;
      const sentences = lines.map((text, i) => {
        const start = Math.round((i * step + 0.2) * 100) / 100, end = Math.round(((i + 1) * step - 0.25) * 100) / 100;
        const chars = [...text];
        const wd = (end - start) / chars.length;
        return { start, end, text, words: chars.map((c, k) => ({ w: c, s: Math.round((start + k * wd) * 100) / 100, e: Math.round((start + (k + 1) * wd) * 100) / 100 })) };
      });
      return { sentences, cost: { provider: 'mock', model: 'mock', yuan: (total / 3600) * 0.288 } };
    },
  };
}
