// 原片音乐分轨（2026-12-08 拍板 P3）：provider 可插拔 + 分离后三项检查 + 成片取哪条音乐。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeAudioSeparation, buildArkSepBody, parseArkSepResult } from '../src/providers/misc/index.js';
import { checkSeparatedBgm, BGM_CHECK, separateBgm } from '../src/pipeline/analyze.js';
import { pickBgm, bgmAskText } from '../src/pipeline/compose.js';
import { loadConfig, configSummary } from '../src/config.js';

const baseCfg = (audioSep) => ({ audioSep, ark: { apiKey: 'test-ark-key', baseUrl: 'https://ark.example.com/api/v3' } });

/** 假 fetch：按顺序吐 JSON；下载地址返回二进制 */
function fakeFetch({ posts = [], polls = [] } = {}) {
  const calls = [];
  const jsonRes = (v) => ({ ok: true, status: 200, text: async () => JSON.stringify(v) });
  const fn = async (url, init = {}) => {
    const method = init.method || 'POST';
    calls.push(`${method} ${url}`);
    if (/\.m4a$|\.mp3$|\.wav$/.test(url)) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('BGM-BYTES') };
    if (method === 'GET') return jsonRes(polls.shift() || { status: 'running' });
    return jsonRes(posts.shift() || { task_id: 't1' });
  };
  fn.calls = calls;
  return fn;
}

test('没配置就不能用：none / http 无地址 / ark-audio 无地址 → enabled=false 且有原因', () => {
  const none = makeAudioSeparation(baseCfg({ provider: 'none' }));
  assert.equal(none.enabled, false);
  assert.match(none.reason, /未启用/);
  assert.equal(typeof none.separate, 'function');
  for (const p of ['http', 'ark-audio']) {
    const sep = makeAudioSeparation(baseCfg({ provider: p, endpoint: '' }));
    assert.equal(sep.enabled, false, `${p} 没配地址不该启用`);
    assert.match(sep.reason, /未配置/);
  }
  assert.throws(() => makeAudioSeparation(baseCfg({ provider: 'demucs' })), (e) => e.code === 'PROVIDER_CONFIG');
});

test('自建服务（http）：提交 → 轮询 running → succeeded → 下载伴奏；费用按分钟算', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-sep-'));
  const out = join(dir, 'bgm.m4a');
  const fetchImpl = fakeFetch({ posts: [{ task_id: 't1' }], polls: [{ status: 'running' }, { status: 'succeeded', accompaniment_url: 'https://x.test/bgm.m4a' }] });
  const sep = makeAudioSeparation(baseCfg({ provider: 'http', endpoint: 'https://sep.test/api/separate', token: 'tk', pricePerMin: 0.35 }), { fetchImpl, pollMs: 1, timeoutMs: 5000, sleep: async () => {} });
  assert.equal(sep.enabled, true);
  assert.equal(sep.name, 'http');
  const r = await sep.separate({ file: '/nope.mp4', url: 'https://x.test/source.mp4', out, durationSec: 30 });
  assert.ok(existsSync(out));
  assert.equal(readFileSync(out).toString(), 'BGM-BYTES');
  assert.equal(r.file, out);
  assert.equal(r.cost.yuan, 0.175, '30 秒 × 0.35 元/分钟 = 0.175 元');
  assert.equal(r.cost.provider, 'http');
  assert.ok(fetchImpl.calls.some((c) => c.startsWith('GET https://sep.test/api/separate/t1')), '按 task_id 轮询');
});

test('自建服务（http）：任务是 failed → 抛错，交给上层回退', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-sep-'));
  const fetchImpl = fakeFetch({ posts: [{ task_id: 't1' }], polls: [{ status: 'failed', error: '模型炸了' }] });
  const sep = makeAudioSeparation(baseCfg({ provider: 'http', endpoint: 'https://sep.test/api/separate' }), { fetchImpl, pollMs: 1, timeoutMs: 5000, sleep: async () => {} });
  await assert.rejects(() => sep.separate({ url: 'https://x.test/s.mp4', out: join(dir, 'bgm.m4a'), durationSec: 10 }), (e) => e.code === 'PROVIDER_ERROR' && /失败/.test(e.message));
});

test('方舟音频分轨：请求体和结果解析（字段按公开文档推定，联调要核对）', () => {
  const body = buildArkSepBody({ url: 'https://x.test/s.mp4', model: 'doubao-seed-audio-1-5-261128' });
  assert.equal(body.model, 'doubao-seed-audio-1-5-261128');
  assert.equal(buildArkSepBody({ url: 'https://x.test/s.mp4' }).model, 'doubao-seed-audio-1-5-261128', '默认模型带日期后缀');
  assert.equal(body.output_format, 'wav');
  assert.equal(body.content.find((c) => c.type === 'audio_url').audio_url.url, 'https://x.test/s.mp4');
  assert.equal(body.content.find((c) => c.type === 'audio_url').role, 'separate_audio');
  assert.ok(body.content.some((c) => c.type === 'text' && /分轨/.test(c.text)));
  // 有多轨：取 bgm 那一条
  assert.deepEqual(parseArkSepResult({ content: { audios: [{ type: 'speaker', url: 'a' }, { type: 'bgm', url: 'b' }] } }), { status: 'succeeded', url: 'b' });
  // 没有 type 就按描述认
  assert.deepEqual(parseArkSepResult({ content: { audios: [{ url: 'a', description: '人声' }, { url: 'b', description: '背景音乐' }] } }), { status: 'succeeded', url: 'b' });
  // 只有一条轨 = 没分开（很可能还是原音轨）→ 不能当伴奏
  assert.equal(parseArkSepResult({ content: { audios: [{ type: 'speaker', url: 'a' }] } }).status, 'failed');
  assert.equal(parseArkSepResult({ error: { message: '额度不足' } }).status, 'failed');
  assert.equal(parseArkSepResult({ id: 'task-1' }).taskId, 'task-1');
});

test('分离出来的伴奏要过三项检查：时长、静音、残留人声', () => {
  const transcript = '你是不是也一直挑不到合适的手镯 今天教你三秒看出好坏';
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10.2, meanDb: -20, residueText: '', transcriptText: transcript }), { ok: true, reason: '' });
  assert.deepEqual(checkSeparatedBgm({ duration: 12, srcDuration: 10, meanDb: -20, transcriptText: transcript }), { ok: false, reason: '时长不对' });
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10, meanDb: -50, transcriptText: transcript }), { ok: false, reason: '几乎没声音' });
  // 认出的字数 ≥ 原口播的 30%
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10, meanDb: -20, residueText: '挑不到合适的手镯', transcriptText: transcript }), { ok: false, reason: '残留人声' });
  // 或和原口播连续 ≥8 个字相同
  const lcs = checkSeparatedBgm({ duration: 10, srcDuration: 10, meanDb: -20, residueText: '嗯嗯今天教你三秒看出好坏嗯', transcriptText: transcript });
  assert.deepEqual(lcs, { ok: false, reason: '残留人声' });
  // 原片没有口播就跳过残留检查
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10, meanDb: -20, residueText: '随便说点什么', transcriptText: '' }), { ok: true, reason: '' });
  assert.equal(BGM_CHECK.maxDurationDiffSec, 0.5);
});

test('成片取哪条音乐（D85）：用原片音乐就真用；有口播的原片绝不整条用原音轨；用不了就问客户，不悄悄换', () => {
  const src = { storageKey: 'p/benchmark.mp4', bgmKey: 'p/bm_bgm.m4a' };
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'original' } }, src }), { kind: 'original', key: 'p/bm_bgm.m4a' });
  // 原片只有背景音乐（没人讲话）→ 原音轨本身就是背景音乐，整条直接用
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'original' } }, src: { storageKey: 'p/benchmark.mp4' }, hasSpeech: false }), { kind: 'original', key: 'p/benchmark.mp4', whole: true });
  // 有口播、没分出伴奏 → 问客户（不再退回节奏相近的音乐）
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'original' } }, src: { storageKey: 'p/benchmark.mp4', bgmFallback: '分轨失败' } }), { kind: 'ask', reason: '分轨失败', canAccept: false });
  // 分出来了但残留人声：问客户，可以选「仍然用」；选了才用
  const residue = { storageKey: 'p/benchmark.mp4', bgmFallback: '残留人声', bgmCheckKey: 'p/bm_bgm_check.m4a' };
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'original' } }, src: residue }), { kind: 'ask', reason: '残留人声', canAccept: true });
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'original', acceptResidue: true } }, src: residue }), { kind: 'original', key: 'p/bm_bgm_check.m4a', residue: true });
  assert.match(bgmAskText({ reason: '残留人声' }), /还能听到原来的说话声/);
  // 就算 bgmKey 被误写成原音轨，有口播时也不用
  assert.equal(pickBgm({ opts: {}, src: { storageKey: 'p/benchmark.mp4', bgmKey: 'p/benchmark.mp4' } }).kind, 'ask');
  // 不知道有没有口播（老数据）按有口播处理：不整条用原音轨
  assert.equal(pickBgm({ opts: {}, src: { storageKey: 'p/benchmark.mp4' } }).kind, 'ask');
  assert.equal(pickBgm({ opts: {}, src: { storageKey: 'p/benchmark.mp4', hasAudio: false }, hasSpeech: false }).kind, 'ask', '原片没声音');
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'none' } }, src }), { kind: 'none' });
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'upload', assetId: 'ast_1' } }, src }), { kind: 'upload', assetId: 'ast_1' });
  assert.equal(pickBgm({ opts: { bgm: { mode: 'upload' } }, src }).kind, 'ask', '选了上传但没传');
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'ambient' } }, src }), { kind: 'ambient' });
});

test('真实模式没配分轨地址 / Key：视为未启用，后台只显示有没有配（不显示地址和令牌）', () => {
  const KEYS = ['PROVIDER_MODE', 'LJ_SKIP_DOTENV', 'DATA_DIR', 'APP_SECRET', 'AUDIO_SEPARATION_PROVIDER', 'AUDIO_SEPARATION_ENDPOINT', 'AUDIO_SEPARATION_TOKEN', 'MEDIAKIT_API_KEY', 'LIPSYNC_PROVIDER'];
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, { PROVIDER_MODE: 'real', LJ_SKIP_DOTENV: '1', DATA_DIR: mkdtempSync(join(tmpdir(), 'lj-cfg-')), APP_SECRET: 'test-secret' });
  try {
    const cfg = loadConfig();
    assert.equal(cfg.audioSep.provider, 'volc-mediakit', '真实模式默认火山 AI MediaKit 分轨');
    assert.equal(cfg.audioSep.pricePerMin, 0.07);
    assert.equal(cfg.lipsync.pricePerSec, 0.0167);
    const sep = makeAudioSeparation(cfg);
    assert.equal(sep.enabled, false);
    assert.match(sep.reason, /未配置 MEDIAKIT_API_KEY/);
    const summary = configSummary(cfg);
    assert.match(summary.audioSep, /未配置/);
    assert.match(summary.lipsync, /未配置/);
    assert.ok(!summary.audioSep.includes('http'), '摘要里不放地址');
    // 配了 Key 就显示「已配置」，但仍然不输出 Key 的值
    process.env.MEDIAKIT_API_KEY = 'mk-super-secret-key';
    const cfgMk = loadConfig();
    assert.equal(makeAudioSeparation(cfgMk).enabled, true);
    const sMk = configSummary(cfgMk);
    assert.match(sMk.audioSep, /MEDIAKIT_API_KEY 已配置/);
    assert.match(sMk.lipsync, /MEDIAKIT_API_KEY 已配置/);
    assert.ok(!JSON.stringify(sMk).includes('mk-super-secret-key'));
    delete process.env.MEDIAKIT_API_KEY;
    // 备份通道 ark-audio：配了地址就显示「已配置」，但仍然不输出地址和令牌的值
    process.env.AUDIO_SEPARATION_PROVIDER = 'ark-audio';
    process.env.AUDIO_SEPARATION_ENDPOINT = 'https://secret.example.com/sep';
    process.env.AUDIO_SEPARATION_TOKEN = 'super-secret-token';
    const cfg2 = loadConfig();
    assert.equal(makeAudioSeparation(cfg2).enabled, true);
    const s2 = configSummary(cfg2);
    assert.match(s2.audioSep, /已配置/);
    assert.ok(!JSON.stringify(s2).includes('secret.example.com'));
    assert.ok(!JSON.stringify(s2).includes('super-secret-token'));
  } finally {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// —— R9-6 ——

test('R9-6：检查做不了就不用（时长探测失败 / 音量测不到）', () => {
  assert.deepEqual(checkSeparatedBgm({ duration: null, srcDuration: 10, meanDb: -20 }), { ok: false, reason: '时长不对' });
  assert.deepEqual(checkSeparatedBgm({ duration: NaN, srcDuration: 10, meanDb: -20 }), { ok: false, reason: '时长不对' });
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: null, meanDb: -20 }), { ok: false, reason: '时长不对' });
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10, meanDb: null }), { ok: false, reason: '检查没完成' });
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10 }), { ok: false, reason: '检查没完成' });
  // 原来的 6 组不受影响
  assert.deepEqual(checkSeparatedBgm({ duration: 10, srcDuration: 10.2, meanDb: -20 }), { ok: true, reason: '' });
});

/** separateBgm 的假 S：分轨成功；probe / meanVolume / ASR 可注入 */
function bgmS({ asrThrows = false } = {}) {
  const files = new Set();
  const S = {
    cfg: { providerMode: 'mock' },
    providers: {
      audioSep: { enabled: true, name: 'mock', separate: async ({ out }) => ({ file: out, cost: { provider: 'mock', model: 'm', yuan: 0.1 } }) },
      asr: { transcribe: async () => { if (asrThrows) throw new Error('asr 挂了'); return { sentences: [], cost: null }; } },
    },
    localCopy: async (k, dir) => join(dir, 'src.mp4'),
    modelUrl: async (k) => `file://${k}`,
    putFile: async (k) => { files.add(k); },
    recordCost: () => {},
    tmpDir: () => mkdtempSync(join(tmpdir(), 'lj-bgm-')),
    rmTmp: () => {},
  };
  const ctx = { log: () => {}, warn: () => {} };
  return { S, ctx, files };
}

test('R9-6：伴奏转文字失败 → 不写 bgm、回退相近音乐（检查没完成）', async () => {
  const { S, ctx, files } = bgmS({ asrThrows: true });
  const r = await separateBgm(S, ctx, { manifest: { sourceKey: 'p/src.mp4' }, meta: { hasAudio: true, duration: 10 }, prefix: 'p', sentences: [{ text: '你是不是也一直挑不到合适的手镯' }] }, { probe: async () => ({ duration: 10 }), meanVolume: async () => -20 });
  assert.equal(r.key, null);
  assert.equal(r.fallback, '检查没完成');
  assert.ok(!files.has('p_bgm.m4a'), '没过检查就不该写出成片用的伴奏');
});

test('R9-6：探测时长失败 → 不复用（key 为 null）', async () => {
  const { S, ctx } = bgmS();
  const r = await separateBgm(S, ctx, { manifest: { sourceKey: 'p/src.mp4' }, meta: { hasAudio: true, duration: 10 }, prefix: 'p', sentences: [] }, { probe: async () => { throw new Error('ffprobe 挂了'); }, meanVolume: async () => -20 });
  assert.equal(r.key, null);
  assert.equal(r.fallback, '时长不对');
});

test('R9-6：三项都正常、伴奏里没人声 → 用过检查的伴奏', async () => {
  const { S, ctx, files } = bgmS();
  const r = await separateBgm(S, ctx, { manifest: { sourceKey: 'p/src.mp4' }, meta: { hasAudio: true, duration: 10 }, prefix: 'p', sentences: [{ text: '你是不是也一直挑不到合适的手镯' }] }, { probe: async () => ({ duration: 10 }), meanVolume: async () => -20 });
  assert.equal(r.key, 'p_bgm.m4a');
  assert.ok(files.has('p_bgm.m4a'));
});

test('R9-6：方舟兜底选轨收紧：混合 / 人声 / 没 type 一律不当伴奏', () => {
  const sh = (audios) => parseArkSepResult({ content: { audios } });
  assert.equal(sh([{ type: 'speaker', url: 'a' }, { type: 'composite', url: 'b' }]).status, 'failed');
  assert.equal(sh([{ url: 'a', description: '人声' }, { url: 'b', description: '原音频' }]).status, 'failed');
  assert.equal(sh([{ type: 'composite', description: '含背景音乐的混合音频', url: 'a' }, { type: 'speaker', url: 'b' }]).status, 'failed');
  assert.deepEqual(sh([{ type: 'speaker', url: 'a' }, { type: 'sfx', url: 'b' }]), { status: 'succeeded', url: 'b' }, '都带 type 时才能兜底');
  assert.equal(sh([{ url: 'a' }, { type: 'sfx', url: 'b' }]).status, 'failed', '有一条没 type 就不兜底');
});
