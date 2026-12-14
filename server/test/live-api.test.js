// 真实接口适配（2026-12-12）：火山豆包语音合成 2.0（v3 流式）、AI MediaKit 对口型 / 人声分离（异步任务）、百炼新默认模型。全部用假 fetch，不出网。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeVolcTts, parseJsonObjects } from '../src/providers/tts/index.js';
import { makeLipsync, makeAudioSeparation } from '../src/providers/misc/index.js';
import { loadConfig, configSummary } from '../src/config.js';

const b64 = (s) => Buffer.from(s).toString('base64');
const jsonRes = (v, status = 200) => ({ ok: status < 400, status, text: async () => (typeof v === 'string' ? v : JSON.stringify(v)) });
const ttsCfg = { asr: { volcAppId: 'app-1', volcToken: 'tok-1' }, tts: { volcVoice: 'zh_female_vv_uranus_bigtts', volcResourceId: 'seed-tts-2.0', clonePriceYuan: 5 } };

// ——— 火山 TTS 2.0 ———
function ttsFetch(bodyText, status = 200) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return jsonRes(bodyText, status); };
  fn.calls = calls;
  return fn;
}

test('TTS 2.0：请求地址 / 头 / 请求体；多块 base64 拼成一个 MP3；句子块（data 为 null）和 20000000 结束块不报错', async () => {
  const stream = [
    { code: 0, message: '', data: b64('AAA') },
    { code: 0, message: '', data: null, sentence: { text: '你好', words: [] } },
    { code: 0, message: '', data: b64('BBB') },
    { code: 20000000, message: 'ok', data: null, usage: { text_words: 2 } },
  ].map((o) => JSON.stringify(o)).join('\n');
  const fetchImpl = ttsFetch(stream);
  const tts = makeVolcTts(ttsCfg, { fetchImpl });
  const r = await tts.synthesize({ text: '你好呀朋友', speed: 1.0 });
  assert.equal(r.buffer.toString(), 'AAABBB');
  assert.equal(r.format, 'mp3');
  assert.equal(r.cost.provider, 'volc-tts');
  assert.equal(r.cost.model, 'zh_female_vv_uranus_bigtts');
  assert.ok(Math.abs(r.cost.yuan - 5 * 0.0003) < 1e-12, '每字 0.0003 元');
  const c = fetchImpl.calls[0];
  assert.equal(c.url, 'https://openspeech.bytedance.com/api/v3/tts/unidirectional');
  assert.equal(c.init.method, 'POST');
  assert.equal(c.init.headers['X-Api-App-Id'], 'app-1');
  assert.equal(c.init.headers['X-Api-Access-Key'], 'tok-1');
  assert.equal(c.init.headers['X-Api-Resource-Id'], 'seed-tts-2.0');
  assert.match(c.init.headers['X-Api-Request-Id'], /^[0-9a-f-]{36}$/);
  assert.equal(c.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(c.body, { user: { uid: 'lingjing' }, req_params: { text: '你好呀朋友', speaker: 'zh_female_vv_uranus_bigtts', audio_params: { format: 'mp3', sample_rate: 24000, speech_rate: 0 } } });
});

test('TTS 2.0：{..}{..} 直接相连、字符串里带花括号和转义引号也能切对；换音色 / 换资源 ID', async () => {
  const text = JSON.stringify({ code: 0, data: b64('X1') }) + JSON.stringify({ code: 0, data: null, sentence: { text: '含}花{括号和"引号\\' } }) + JSON.stringify({ code: 0, data: b64('X2') }) + '  \r\n' + JSON.stringify({ code: 20000000, message: 'ok' });
  assert.equal(parseJsonObjects(text).length, 4);
  assert.deepEqual(parseJsonObjects('x{"a":1}y{"b":"}"}'), [{ a: 1 }, { b: '}' }]);
  const fetchImpl = ttsFetch(text);
  const tts = makeVolcTts({ ...ttsCfg, tts: { ...ttsCfg.tts, volcResourceId: 'seed-tts-2.0-x' } }, { fetchImpl });
  const r = await tts.synthesize({ text: 'a', voice: 'zh_male_m191_uranus_bigtts' });
  assert.equal(r.buffer.toString(), 'X1X2');
  assert.equal(fetchImpl.calls[0].body.req_params.speaker, 'zh_male_m191_uranus_bigtts');
  assert.equal(fetchImpl.calls[0].init.headers['X-Api-Resource-Id'], 'seed-tts-2.0-x');
});

test('TTS 2.0：speed → speech_rate（四舍五入、夹在 -50~100）', async () => {
  const ok = JSON.stringify({ code: 0, data: b64('A') }) + JSON.stringify({ code: 20000000 });
  const rate = async (speed) => { const f = ttsFetch(ok); await makeVolcTts(ttsCfg, { fetchImpl: f }).synthesize({ text: 'a', speed }); return f.calls[0].body.req_params.audio_params.speech_rate; };
  assert.equal(await rate(1.0), 0);
  assert.equal(await rate(1.2), 20);
  assert.equal(await rate(1.256), 26);
  assert.equal(await rate(0.8), -20);
  assert.equal(await rate(0.1), -50);
  assert.equal(await rate(5), 100);
});

test('TTS 2.0：中间块报错 → PROVIDER_ERROR；没有音频 → PROVIDER_ERROR；HTTP 非 2xx → 抛错；缺凭证 → PROVIDER_CONFIG', async () => {
  const errStream = JSON.stringify({ code: 0, data: b64('A') }) + '\n' + JSON.stringify({ code: 45000000, message: 'quota exceeded' });
  await assert.rejects(() => makeVolcTts(ttsCfg, { fetchImpl: ttsFetch(errStream) }).synthesize({ text: 'a' }), (e) => e.code === 'PROVIDER_ERROR' && /quota exceeded/.test(e.message));
  await assert.rejects(() => makeVolcTts(ttsCfg, { fetchImpl: ttsFetch(JSON.stringify({ code: 20000000, message: 'ok' })) }).synthesize({ text: 'a' }), (e) => e.code === 'PROVIDER_ERROR' && /没有返回音频/.test(e.message));
  await assert.rejects(() => makeVolcTts(ttsCfg, { fetchImpl: ttsFetch(JSON.stringify({ code: 55000000, message: 'forbidden resource' }), 403) }).synthesize({ text: 'a' }), (e) => e.code === 'PROVIDER_CONFIG' && /forbidden resource/.test(e.message));
  await assert.rejects(() => makeVolcTts({ ...ttsCfg, asr: {} }, { fetchImpl: ttsFetch('') }).synthesize({ text: 'a' }), (e) => e.code === 'PROVIDER_CONFIG');
});

test('TTS 2.0：音色列表是 uranus_bigtts 五个；声音复刻接口原样保留', () => {
  const tts = makeVolcTts(ttsCfg);
  assert.deepEqual(tts.voices.map((v) => v.id), ['zh_female_vv_uranus_bigtts', 'zh_female_shuangkuaisisi_uranus_bigtts', 'zh_female_xiaohe_uranus_bigtts', 'zh_male_m191_uranus_bigtts', 'zh_male_taocheng_uranus_bigtts']);
  assert.equal(tts.voices[0].name, 'Vivi 2.0（女）');
  assert.equal(typeof tts.cloneVoice, 'function');
  assert.equal(typeof tts.cloneStatus, 'function');
});

// ——— AI MediaKit ———
const mkCfg = (extra = {}) => ({ mediakit: { apiKey: 'mk-key', baseUrl: 'https://mk.test/' }, lipsync: { provider: 'volc-mediakit', pricePerSec: 0.0167 }, ...extra });
const fast = { pollMs: 1, timeoutMs: 5000, sleep: async () => {} };
function mkFetch({ post, polls = [] }) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = init.method || 'POST';
    calls.push({ method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    if (/\.(m4a|mp4)$/.test(url)) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('MK-BYTES') };
    if (method === 'GET') return jsonRes(polls.shift() || { status: 'running' });
    return jsonRes(post);
  };
  fn.calls = calls;
  return fn;
}

test('对口型（MediaKit）：提交 → 轮询 running → completed（顶层 video_url）；请求头和费用', async () => {
  const fetchImpl = mkFetch({ post: { task_id: 'lip-1' }, polls: [{ status: 'running' }, { status: 'completed', video_url: 'https://cdn.test/out.mp4' }] });
  const lip = makeLipsync(mkCfg(), { fetchImpl, ...fast });
  assert.equal(lip.enabled, true);
  const r = await lip.sync({ videoUrl: 'https://v.test/a.mp4', audioUrl: 'https://v.test/a.m4a', durationSec: 6 });
  assert.equal(r.videoUrl, 'https://cdn.test/out.mp4');
  assert.ok(Math.abs(r.cost.yuan - 6 * 0.0167) < 1e-12);
  const [post, ...gets] = fetchImpl.calls;
  assert.equal(post.url, 'https://mk.test/api/v1/tools/lip-sync');
  assert.equal(post.headers.Authorization, 'Bearer mk-key');
  assert.deepEqual(post.body, { video_url: 'https://v.test/a.mp4', audio_url: 'https://v.test/a.m4a' });
  assert.equal(gets.length, 2);
  assert.ok(gets.every((g) => g.method === 'GET' && g.url === 'https://mk.test/api/v1/tasks/lip-1'));
});

test('对口型（MediaKit）：result.video_url / data.task_id / data.video_url / 提交就同步返回 / succeeded 都认', async () => {
  const run = async (post, polls) => makeLipsync(mkCfg(), { fetchImpl: mkFetch({ post, polls }), ...fast }).sync({ videoUrl: 'v', audioUrl: 'a', durationSec: 1 });
  assert.equal((await run({ data: { task_id: 't2' } }, [{ status: 'succeeded', result: { video_url: 'https://cdn.test/r.mp4' } }])).videoUrl, 'https://cdn.test/r.mp4');
  assert.equal((await run({ task_id: 't3' }, [{ data: { status: 'completed', video_url: 'https://cdn.test/d.mp4' } }])).videoUrl, 'https://cdn.test/d.mp4');
  const direct = mkFetch({ post: { video_url: 'https://cdn.test/sync.mp4' } });
  assert.equal((await makeLipsync(mkCfg(), { fetchImpl: direct, ...fast }).sync({ videoUrl: 'v', audioUrl: 'a' })).videoUrl, 'https://cdn.test/sync.mp4');
  assert.equal(direct.calls.length, 1, '同步返回不再轮询');
});

test('对口型（MediaKit）：failed / 完成但没地址 / 没 task_id / 超时 / 没 Key → 抛错', async () => {
  const mk = (post, polls, cfg = mkCfg(), opts = fast) => makeLipsync(cfg, { fetchImpl: mkFetch({ post, polls }), ...opts }).sync({ videoUrl: 'v', audioUrl: 'a' });
  await assert.rejects(() => mk({ task_id: 't' }, [{ status: 'failed', error: { message: '没检测到人脸' } }]), (e) => e.code === 'PROVIDER_ERROR' && /没检测到人脸/.test(e.message));
  await assert.rejects(() => mk({ task_id: 't' }, [{ status: 'completed' }]), (e) => e.code === 'PROVIDER_ERROR' && /没有返回结果地址/.test(e.message));
  await assert.rejects(() => mk({}, []), (e) => e.code === 'PROVIDER_ERROR' && /任务编号/.test(e.message));
  await assert.rejects(() => mk({ task_id: 't' }, [], mkCfg(), { pollMs: 1, timeoutMs: 20, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }), (e) => e.code === 'PROVIDER_ERROR' && /超时/.test(e.message));
  await assert.rejects(() => mk({ task_id: 't' }, [], mkCfg({ mediakit: {} })), (e) => e.code === 'PROVIDER_CONFIG' && /MEDIAKIT_API_KEY/.test(e.message));
});

test('分轨（MediaKit separate-voice）：提交 → 轮询 → 下载 music_audio_url；按分钟计费；视频输入用 video_url', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-mk-'));
  const out = join(dir, 'bgm.m4a');
  const fetchImpl = mkFetch({ post: { task_id: 'sep-1' }, polls: [{ status: 'running' }, { status: 'completed', music_audio_url: 'https://cdn.test/music.m4a', voice_audio_url: 'https://cdn.test/voice.m4a' }] });
  const sep = makeAudioSeparation({ ...mkCfg(), audioSep: { provider: 'volc-mediakit', pricePerMin: 0.07 } }, { fetchImpl, ...fast });
  assert.equal(sep.enabled, true);
  assert.equal(sep.name, 'volc-mediakit');
  const r = await sep.separate({ url: 'https://v.test/source.mp4?sig=abc', out, durationSec: 30 });
  assert.equal(r.file, out);
  assert.ok(existsSync(out));
  assert.equal(readFileSync(out).toString(), 'MK-BYTES');
  assert.deepEqual(r.cost, { provider: 'volc-mediakit', model: 'separate-voice', yuan: 0.035 });
  const [post, ...rest] = fetchImpl.calls;
  assert.equal(post.url, 'https://mk.test/api/v1/tools/separate-voice');
  assert.equal(post.headers.Authorization, 'Bearer mk-key');
  assert.deepEqual(post.body, { video_url: 'https://v.test/source.mp4?sig=abc', scene: 'Narrate', output_format: 'm4a' });
  assert.ok(rest.some((c) => c.method === 'GET' && c.url === 'https://mk.test/api/v1/tasks/sep-1'));
  assert.ok(rest.some((c) => c.url === 'https://cdn.test/music.m4a'), '下载的是音乐轨，不是人声轨');
});

test('分轨（MediaKit）：result.background_audio_url 也认；纯音频输入用 audio_url；failed 抛错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-mk-'));
  const cfg = { ...mkCfg(), audioSep: { provider: 'volc-mediakit', pricePerMin: 0.07 } };
  const f1 = mkFetch({ post: { data: { task_id: 's2' } }, polls: [{ status: 'succeeded', result: { background_audio_url: 'https://cdn.test/bg.m4a' } }] });
  await makeAudioSeparation(cfg, { fetchImpl: f1, ...fast }).separate({ url: 'https://v.test/voice.m4a', out: join(dir, 'a.m4a'), durationSec: 10 });
  assert.deepEqual(f1.calls[0].body, { audio_url: 'https://v.test/voice.m4a', scene: 'Narrate', output_format: 'm4a' });
  assert.equal(readFileSync(join(dir, 'a.m4a')).toString(), 'MK-BYTES');
  const f2 = mkFetch({ post: { task_id: 's3' }, polls: [{ status: 'failed', message: '音频太短' }] });
  await assert.rejects(() => makeAudioSeparation(cfg, { fetchImpl: f2, ...fast }).separate({ url: 'https://v.test/s.mp4', out: join(dir, 'b.m4a'), durationSec: 10 }), (e) => e.code === 'PROVIDER_ERROR' && /音频太短/.test(e.message));
});

test('分轨（MediaKit）：没配 MEDIAKIT_API_KEY → enabled=false 且有原因；separate 返回 null', async () => {
  const sep = makeAudioSeparation({ mediakit: { apiKey: '' }, audioSep: { provider: 'volc-mediakit' } });
  assert.equal(sep.enabled, false);
  assert.equal(sep.reason, '未配置 MEDIAKIT_API_KEY');
  assert.equal(await sep.separate(), null);
});

// ——— 配置默认值 ———
test('真实模式新默认值：百炼模型、火山 TTS 2.0、MediaKit', () => {
  const KEYS = ['PROVIDER_MODE', 'LJ_SKIP_DOTENV', 'DATA_DIR', 'APP_SECRET', 'VISION_MODEL', 'VISION_QC_MODEL', 'ALIYUN_TTS_MODEL', 'VOLC_TTS_VOICE', 'VOLC_TTS_RESOURCE_ID', 'MEDIAKIT_API_KEY', 'MEDIAKIT_BASE_URL', 'LIPSYNC_PRICE_PER_SEC_YUAN', 'AUDIO_SEPARATION_PROVIDER', 'AUDIO_SEPARATION_PRICE_PER_MIN_YUAN', 'AUDIO_SEPARATION_MODEL', 'LIPSYNC_PROVIDER'];
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { PROVIDER_MODE: 'real', LJ_SKIP_DOTENV: '1', DATA_DIR: mkdtempSync(join(tmpdir(), 'lj-cfg-')), APP_SECRET: 'test-secret' });
  try {
    const cfg = loadConfig();
    assert.equal(cfg.vision.model, 'qwen3.7-plus');
    assert.equal(cfg.vision.qcModel, 'qwen3.7-plus');
    assert.equal(cfg.tts.aliyunModel, 'qwen3-tts-flash');
    assert.equal(cfg.tts.volcVoice, 'zh_female_vv_uranus_bigtts');
    assert.equal(cfg.tts.volcResourceId, 'seed-tts-2.0');
    assert.equal(cfg.mediakit.baseUrl, 'https://mediakit.cn-beijing.volces.com');
    assert.equal(cfg.mediakit.apiKey, '');
    assert.equal(cfg.lipsync.provider, 'volc-mediakit');
    assert.equal(cfg.lipsync.pricePerSec, 0.0167);
    assert.equal(cfg.audioSep.provider, 'volc-mediakit');
    assert.equal(cfg.audioSep.pricePerMin, 0.07);
    assert.equal(cfg.audioSep.model, 'doubao-seed-audio-1-5-261128');
    process.env.MEDIAKIT_API_KEY = 'k-secret-123';
    process.env.VOLC_TTS_RESOURCE_ID = 'seed-tts-x';
    const c2 = loadConfig();
    assert.equal(c2.mediakit.apiKey, 'k-secret-123');
    assert.equal(c2.tts.volcResourceId, 'seed-tts-x');
    assert.ok(!JSON.stringify(configSummary(c2)).includes('k-secret-123'));
  } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// ——— 阿里云 Paraformer：纯配乐 / 无人声视频 ———
import { makeParaformer, isNoSpeechResult } from '../src/providers/asr/index.js';
import { separateBgm } from '../src/pipeline/analyze.js';

const asrCfg = { llm: { apiKey: 'test-key' }, asr: { paraformerModel: 'paraformer-v2' } };
function asrFetch(poll) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'POST' });
    if (String(url).includes('/audio/asr/transcription')) return jsonRes({ output: { task_id: 'asr-1', task_status: 'PENDING' } });
    if (String(url).includes('/tasks/')) return jsonRes(poll);
    if (String(url).includes('result.test')) return jsonRes({ transcripts: [{ sentences: [{ begin_time: 0, end_time: 1200, text: '你好', words: [] }] }] });
    return jsonRes({}, 404);
  };
  fn.calls = calls;
  return fn;
}

test('Paraformer：子任务 FAILED + SUCCESS_WITH_NO_VALID_FRAGMENT → 按没有口播返回空句子，不抛错', async () => {
  const f = asrFetch({ output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'FAILED', code: 'SUCCESS_WITH_NO_VALID_FRAGMENT', message: 'SUCCESS_WITH_NO_VALID_FRAGMENT' }] } });
  const r = await makeParaformer(asrCfg, { fetchImpl: f }).transcribe({ url: 'https://v.test/a.mp4', durationSec: 9, meta: { purpose: 'bgmCheck' } });
  assert.deepEqual(r.sentences, []);
  assert.equal(r.cost.provider, 'paraformer');
  assert.equal(r.cost.model, 'paraformer-v2');
  assert.ok(Math.abs(r.cost.yuan - (9 / 3600) * 0.288) < 1e-12);
  assert.ok(!f.calls.some((c) => c.url.includes('result.test')), '没有口播时不该再去下载识别结果');
});

test('Paraformer：错误码只写在 message 里 / ASR_RESPONSE_HAVE_NO_WORDS / 整个任务 FAILED 也按空口播', async () => {
  const cases = [
    { output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'FAILED', message: 'SUCCESS_WITH_NO_VALID_FRAGMENT' }] } },
    { output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'FAILED', code: 'ASR_RESPONSE_HAVE_NO_WORDS' }] } },
    { output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'SUCCEEDED' }], code: 'SUCCESS_WITH_NO_VALID_FRAGMENT' } },
    { output: { task_status: 'FAILED', code: 'SUCCESS_WITH_NO_VALID_FRAGMENT', message: 'SUCCESS_WITH_NO_VALID_FRAGMENT' } },
    { output: { task_status: 'FAILED', results: [{ subtask_status: 'FAILED', code: 'SUCCESS_WITH_NO_VALID_FRAGMENT' }] } },
  ];
  for (const poll of cases) {
    const r = await makeParaformer(asrCfg, { fetchImpl: asrFetch(poll) }).transcribe({ url: 'https://v.test/a.mp4', durationSec: 10 });
    assert.deepEqual(r.sentences, [], JSON.stringify(poll));
  }
  assert.equal(isNoSpeechResult({ code: 'InvalidFile.DownloadFailed' }), false);
});

test('Paraformer：其他子任务失败 / 任务失败仍然抛错；正常结果照常解析', async () => {
  await assert.rejects(() => makeParaformer(asrCfg, { fetchImpl: asrFetch({ output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'FAILED', code: 'InvalidFile.DownloadFailed', message: 'The audio file cannot be downloaded.' }] } }) }).transcribe({ url: 'u' }), (e) => e.code === 'PROVIDER_ERROR' && /cannot be downloaded/.test(e.message));
  await assert.rejects(() => makeParaformer(asrCfg, { fetchImpl: asrFetch({ output: { task_status: 'FAILED', message: 'internal error' } }) }).transcribe({ url: 'u' }), (e) => e.code === 'PROVIDER_ERROR' && /internal error/.test(e.message));
  const ok = await makeParaformer(asrCfg, { fetchImpl: asrFetch({ output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'SUCCEEDED', transcription_url: 'https://result.test/r.json' }] } }) }).transcribe({ url: 'u', durationSec: 5 });
  assert.equal(ok.sentences.length, 1);
  assert.equal(ok.sentences[0].text, '你好');
});

test('伴奏检查（separateBgm）：Paraformer 对干净伴奏返回无人声 → 检查通过，沿用原片伴奏', async () => {
  const f = asrFetch({ output: { task_status: 'SUCCEEDED', results: [{ subtask_status: 'FAILED', code: 'SUCCESS_WITH_NO_VALID_FRAGMENT' }] } });
  const asr = makeParaformer(asrCfg, { fetchImpl: f });
  const files = new Set();
  const warns = [];
  const S = {
    cfg: { providerMode: 'live' },
    providers: {
      audioSep: { enabled: true, name: 'mock', separate: async ({ out }) => ({ file: out, cost: null }) },
      asr: { transcribe: (a) => asr.transcribe({ ...a, meta: { purpose: 'bgmCheck' } }) },
    },
    localCopy: async (k, dir) => join(dir, 'src.mp4'),
    modelUrl: async (k) => `https://v.test/${k}`,
    putFile: async (k) => { files.add(k); },
    recordCost: () => {},
    tmpDir: () => mkdtempSync(join(tmpdir(), 'lj-bgm-nospeech-')),
    rmTmp: () => {},
  };
  const ctx = { log: () => {}, warn: (m) => warns.push(m) };
  const r = await separateBgm(S, ctx, { manifest: { sourceKey: 'p/src.mp4' }, meta: { hasAudio: true, duration: 9 }, prefix: 'p', sentences: [] }, { probe: async () => ({ duration: 9 }), meanVolume: async () => -18 });
  assert.equal(r.key, 'p_bgm.m4a', JSON.stringify({ r, warns }));
  assert.ok(files.has('p_bgm.m4a'));
});
