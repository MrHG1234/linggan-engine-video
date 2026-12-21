// TTS 与声音克隆。统一输出 { buffer, format, durationSec?, cost }。
import { httpJson, needKey, fetchBuffer, mapErrorCode } from '../http.js';
import { AppError, ERR, retry } from '@lj/shared';
import { randomUUID } from 'node:crypto';
import { synthSpeech } from '@lj/media';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * 火山豆包语音合成 2.0 的 v3 流式返回体 → 一串 JSON 对象。
 * 返回体是「一块接一块」的 JSON（可能换行分隔，也可能 {..}{..} 直接相连），用能识别字符串和转义的花括号配对来切，不能按行 split。
 */
export function parseJsonObjects(text) {
  const out = [];
  const s = String(text ?? '');
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"' && depth > 0) { inStr = true; continue; }
    if (ch === '{') { if (depth === 0) start = i; depth++; }
    else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        try { out.push(JSON.parse(s.slice(start, i + 1))); } catch { /* 坏块跳过：最后没拿到音频会统一报错 */ }
        start = -1;
      }
    }
  }
  return out;
}

// 火山豆包语音合成 2.0（openspeech v3 单向流式 HTTP：/api/v3/tts/unidirectional）+ 声音复刻（mega_tts）
export function makeVolcTts(cfg, { fetchImpl = fetch } = {}) {
  const appid = () => needKey(cfg.asr.volcAppId, 'VOLC_SPEECH_APPID');
  const token = () => needKey(cfg.asr.volcToken, 'VOLC_SPEECH_TOKEN');
  return {
    name: 'volc',
    voices: [
      { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 2.0（女）' },
      { id: 'zh_female_shuangkuaisisi_uranus_bigtts', name: '爽快思思 2.0（女）' },
      { id: 'zh_female_xiaohe_uranus_bigtts', name: '小何 2.0（女）' },
      { id: 'zh_male_m191_uranus_bigtts', name: '云舟 2.0（男）' },
      { id: 'zh_male_taocheng_uranus_bigtts', name: '小天 2.0（男）' },
    ],
    async synthesize({ text, voice, speed = 1.0 }) {
      const speaker = voice || cfg.tts.volcVoice;
      // speed 1.0 = 正常；2.0 的 speech_rate 范围 -50~100（0 = 正常，100 = 2 倍速）
      const speechRate = Math.max(-50, Math.min(100, Math.round(((Number(speed) || 1) - 1) * 100)));
      const body = JSON.stringify({ user: { uid: 'lingjing' }, req_params: { text, speaker, audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: speechRate } } });
      const raw = await retry(async () => {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 120000);
        let res, txt;
        try {
          res = await fetchImpl('https://openspeech.bytedance.com/api/v3/tts/unidirectional', {
            method: 'POST', signal: ac.signal, body,
            headers: { 'X-Api-App-Id': appid(), 'X-Api-Access-Key': token(), 'X-Api-Resource-Id': cfg.tts.volcResourceId || 'seed-tts-2.0', 'X-Api-Request-Id': randomUUID(), 'Content-Type': 'application/json' },
          });
          txt = await res.text();
        } catch (e) {
          if (e instanceof AppError) throw e;
          throw new AppError(ERR.PROVIDER_ERROR, `火山 TTS 网络错误：${e.name === 'AbortError' ? '超时' : e.message}`, { retryable: true });
        } finally { clearTimeout(t); }
        if (!res.ok) {
          const o = parseJsonObjects(txt)[0] || {};
          const msg = o.message || o.error?.message || txt.slice(0, 300) || `HTTP ${res.status}`;
          throw new AppError(mapErrorCode(o.code || '', msg, res.status), `火山 TTS 返回错误（${res.status}）：${String(msg).slice(0, 300)}`, { retryable: res.status >= 500 || res.status === 429, details: { status: res.status } });
        }
        return txt;
      }, { retries: 2, baseMs: 2000, shouldRetry: (e) => e.retryable });
      const chunks = [];
      for (const obj of parseJsonObjects(raw)) {
        if (obj.code !== undefined && obj.code !== 0 && obj.code !== 20000000) throw new AppError(ERR.PROVIDER_ERROR, `火山 TTS 失败：${obj.message || obj.code}`);
        if (obj.code === 0 && obj.data) chunks.push(Buffer.from(obj.data, 'base64'));
      }
      const buffer = Buffer.concat(chunks);
      if (!buffer.length) throw new AppError(ERR.PROVIDER_ERROR, '火山 TTS 没有返回音频');
      return { buffer, format: 'mp3', cost: { provider: 'volc-tts', model: speaker, yuan: text.length * 0.0003 } };
    },
    /** 声音复刻：上传本人录音训练音色（speakerId 需在火山控制台预先申请） */
    async cloneVoice({ audioBuffer, format = 'wav', speakerId }) {
      if (!speakerId) throw new AppError(ERR.BAD_INPUT, '声音复刻需要在火山控制台申请的音色 ID（S_ 开头）');
      const r = await httpJson('https://openspeech.bytedance.com/api/v1/mega_tts/audio/upload', {
        headers: { Authorization: `Bearer;${token()}`, 'Resource-Id': 'volc.megatts.voiceclone' }, fetchImpl, label: '火山声音复刻',
        body: { appid: appid(), speaker_id: speakerId, audios: [{ audio_bytes: audioBuffer.toString('base64'), audio_format: format }], source: 2, language: 0, model_type: 1 },
      });
      if (r?.BaseResp?.StatusCode !== 0) throw new AppError(ERR.PROVIDER_ERROR, `声音复刻上传失败：${r?.BaseResp?.StatusMessage || ''}`);
      return { voiceId: speakerId, status: 'training', cost: { provider: 'volc-tts', model: 'voice-clone', yuan: cfg.tts.clonePriceYuan } };
    },
    async cloneStatus({ voiceId }) {
      const r = await httpJson('https://openspeech.bytedance.com/api/v1/mega_tts/status', { headers: { Authorization: `Bearer;${token()}`, 'Resource-Id': 'volc.megatts.voiceclone' }, body: { appid: appid(), speaker_id: voiceId }, fetchImpl });
      return { status: { 2: 'ready', 4: 'ready', 3: 'failed' }[r?.status] || 'training' };
    },
  };
}

// 阿里 qwen-tts（DashScope HTTP，返回音频 URL）。声音克隆：阿里 CosyVoice 复刻需 WebSocket 合成，v1 未接入。
export function makeAliyunTts(cfg, { fetchImpl = fetch } = {}) {
  return {
    name: 'aliyun',
    voices: [{ id: 'Cherry', name: 'Cherry（女）' }, { id: 'Serena', name: 'Serena（女）' }, { id: 'Ethan', name: 'Ethan（男）' }, { id: 'Chelsie', name: 'Chelsie（女）' }],
    async synthesize({ text, voice }) {
      const r = await httpJson('https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation', {
        headers: { Authorization: `Bearer ${needKey(cfg.llm.apiKey, 'DASHSCOPE_API_KEY')}` }, fetchImpl, label: '阿里 TTS',
        body: { model: cfg.tts.aliyunModel, input: { text, voice: voice || cfg.tts.aliyunVoice } },
      });
      const url = r?.output?.audio?.url;
      if (!url) throw new AppError(ERR.PROVIDER_ERROR, '阿里 TTS 未返回音频');
      return { buffer: await fetchBuffer(url, { fetchImpl }), format: 'wav', cost: { provider: 'aliyun-tts', model: cfg.tts.aliyunModel, yuan: (text.length / 10000) * 2 } };
    },
    async cloneVoice() { throw new AppError(ERR.NOT_IMPLEMENTED, '阿里声音复刻（CosyVoice）需要 WebSocket 合成，v1 请使用火山声音复刻'); },
    async cloneStatus() { return { status: 'failed' }; },
  };
}

/**
 * 照参考声音念稿子（2026-12-19 D96）：火山方舟 Seed-Audio-1.5「音频参考」（文本 + 参考音频 → 用这个音色说话）。
 * POST {ark}/contents/generations，同步返回 content.audios[].url（24 小时有效）；参考音频 2~30 秒、WAV/MP3。
 * 12-19 真机：用说话视频里 5 秒的声音念 33 字口播，一字不差、音高和视频模型生成的一致（偏慢，speech_rate 调快一点）。
 */
export function makeSeedAudioRef(cfg, { fetchImpl = fetch } = {}) {
  const sa = cfg.tts?.seedAudio || {};
  const base = String(cfg.ark?.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/$/, '');
  return async function synthesizeRef({ text, refUrl, speed = 1 }) {
    if (!cfg.ark?.apiKey) throw new AppError(ERR.PROVIDER_CONFIG, '照参考声音配音需要 ARK_API_KEY');
    if (!/^https?:\/\//.test(refUrl || '')) throw new AppError(ERR.BAD_INPUT, '参考声音必须是公网可访问的地址');
    const rate = Math.max(-50, Math.min(100, Math.round((sa.speechRate ?? 20) + (Number(speed) - 1) * 100)));
    const body = {
      model: sa.model || 'doubao-seed-audio-1-5-261128',
      content: [
        { type: 'audio_url', audio_url: { url: refUrl }, role: 'reference_audio' },
        { type: 'text', text: `用 @音频1 的音色朗读，一字不差，语气自然，像平时对着镜头口播一样：“${String(text).trim()}”` },
      ],
      output_format: 'mp3',
      audio_config: { sample_rate: 44100, speech_rate: rate },
    };
    const r = await fetchImpl(`${base}/contents/generations`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.ark.apiKey}` }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new AppError(ERR.PROVIDER_ERROR, `Seed-Audio 配音失败（${r.status}）：${j.error?.message || j.error?.code || ''}`);
    const url = j.content?.audios?.[0]?.url;
    if (!url) throw new AppError(ERR.PROVIDER_ERROR, 'Seed-Audio 没返回音频');
    const buf = Buffer.from(await (await fetchImpl(url)).arrayBuffer());
    const sec = (Number(j.usage?.final_duration_ms || j.usage?.duration_ms) || 0) / 1000;
    return { buffer: buf, format: 'mp3', durationSec: sec, cost: { provider: 'seed-audio', model: body.model, yuan: (sec / 60) * (sa.pricePerMin ?? 1.2) } };
  };
}

export function makeMockTts(cfg = {}) {
  const cfgPrice = cfg.tts?.clonePriceYuan ?? 5;
  return {
    name: 'mock',
    voices: [{ id: 'mock-female', name: '模拟女声' }, { id: 'mock-male', name: '模拟男声' }],
    async synthesize({ text, voice, speed = 1 }) {
      const f = join(tmpdir(), `lj-tts-${randomUUID()}.wav`);
      const r = await synthSpeech(f, { text, charsPerSec: 4.5 * speed, seed: voice === 'mock-male' ? 0 : 3 });
      return { buffer: readFileSync(f), format: 'wav', durationSec: r.duration, cost: { provider: 'mock', model: 'mock', yuan: (text.length / 10000) * 5 } };
    },
    // 模拟与真实同价：声音复刻的一次性费用也按「成本×2」扣
    async cloneVoice() { return { voiceId: `mock-clone-${randomUUID().slice(0, 6)}`, status: 'ready', cost: { provider: 'mock', model: 'voice-clone', yuan: cfgPrice } }; },
    async cloneStatus() { return { status: 'ready' }; },
  };
}
