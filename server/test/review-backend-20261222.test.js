// 2026-12-22 产品评审整改（后端契约）：
//   P0-1 失败体验：PROVIDER_CONFIG 大白话、failedOf 返回 code/retryable、workStatus key='failed'、开工前配置预检
//   P0-3 所有段好了自动合成（音乐要用户选时留给用户）
//   P1-5 粘贴链接自动识别（parseDouyinLink + POST /api/works/from-link）
//   P1-6 视频类型自选（start / PUT /video-type / projectView / detectLooks 加速提示）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ERROR_TEXT, ERR, NOT_RETRYABLE, isRetryableCode } from '@lj/shared';
import { failedOf, workStatus, normalizeVideoType, VIDEO_TYPES } from '../src/routes/works.js';
import { providerIssues } from '../src/services.js';
import { parseDouyinLink, resolveDouyinShortLink } from '../src/pipeline/benchmark-link.js';
import { shouldAutoFinalize } from '../src/pipeline/make.js';
import { detectLooks } from '../src/pipeline/analyze.js';
import { customerError } from '../src/customer-text.js';

async function boot(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-rb${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  const T = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,settings,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'acc_rb', 'rb@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), '{}', T);
  return { app, db, auth, T, cookie: { cookie: `lj_session=${auth.createSession('acc_rb')}` } };
}

// ———————————————— P0-1 失败体验 ————————————————

test('P0-1：PROVIDER_CONFIG 是大白话、承认平台侧问题、给下一步；客户看不到环境变量名', () => {
  const t = ERROR_TEXT.PROVIDER_CONFIG;
  assert.ok(!/服务暂未开通|未开通|联系管理员/.test(t), `还是旧文案：${t}`);
  assert.match(t, /不是你这边的问题/);
  assert.match(t, /换一条|稍后/);
  assert.ok(!/模型|密钥|API|token|服务商|火山|方舟|Seedance|Kling/i.test(t), '不出现实现细节');
  // 配置缺口的具体原因（含环境变量名）只给管理员，客户侧统一换成大白话
  const msg = customerError(ERR.PROVIDER_CONFIG, '开工前检查没通过：缺少环境变量 DASHSCOPE_HAPPYWAN_BASE_URL（生成视频画面）');
  assert.equal(msg, ERROR_TEXT.PROVIDER_CONFIG);
});

test('P0-1：isRetryableCode —— 不可重试集合里的都 false；没错误码按可重试；其它 true', () => {
  for (const code of ['PROVIDER_CONFIG', 'PROVIDER_REJECT', 'BAD_INPUT', 'CONTENT_BLOCKED', 'PRIVACY_VIDEO', 'PRIVACY_IMAGE', 'INSUFFICIENT_CREDITS', 'CREDIT_CAP', 'CANCELLED']) {
    assert.ok(NOT_RETRYABLE.includes(code), `${code} 在不可重试集合里`);
    assert.equal(isRetryableCode(code), false, code);
  }
  assert.equal(isRetryableCode(null), true, '没有 error_code 按可重试');
  assert.equal(isRetryableCode(undefined), true);
  assert.equal(isRetryableCode(''), true);
  assert.equal(isRetryableCode('PROVIDER_ERROR'), true);
  assert.equal(isRetryableCode('TIMEOUT'), true);
  assert.equal(isRetryableCode('AGENT_OFFLINE'), true);
});

function fakeFailedS({ last = null, active = null } = {}) {
  return {
    db: {
      get: (sql) => {
        if (sql.includes("type='make'")) return last;
        if (sql.includes("status IN ('queued','running','waiting')")) return active;
        return null;
      },
      all: () => [],
    },
  };
}

test('P0-1：failedOf 返回 { error, code, retryable }；不可重试码 false，可重试 / 无码 true', () => {
  const p = { id: 'p1', state: 'making', settings: {} };
  for (const code of ['PROVIDER_CONFIG', 'PROVIDER_REJECT', 'BAD_INPUT', 'CONTENT_BLOCKED', 'PRIVACY_VIDEO', 'PRIVACY_IMAGE', 'INSUFFICIENT_CREDITS', 'CREDIT_CAP', 'CANCELLED']) {
    const f = failedOf(fakeFailedS({ last: { status: 'failed', error: 'x', error_code: code } }), p);
    assert.ok(f, `${code} 应返回失败信息`);
    assert.equal(f.code, code);
    assert.equal(f.retryable, false, `${code} 不可重试`);
    assert.ok(f.error, '仍保留给客户看的 error');
  }
  for (const code of ['PROVIDER_ERROR', 'TIMEOUT', 'AGENT_OFFLINE']) {
    const f = failedOf(fakeFailedS({ last: { status: 'failed', error: 'x', error_code: code } }), p);
    assert.equal(f.code, code);
    assert.equal(f.retryable, true, `${code} 可重试`);
  }
  const noCode = failedOf(fakeFailedS({ last: { status: 'failed', error: '没做完', error_code: null } }), p);
  assert.equal(noCode.code, null);
  assert.equal(noCode.retryable, true, '没有 error_code 按可重试');
  // 有进行中的任务 / 不是 making / 暂停 / 等充值 → null
  assert.equal(failedOf(fakeFailedS({ last: { status: 'failed', error: 'x', error_code: 'PROVIDER_ERROR' }, active: { id: 'j2' } }), p), null);
  assert.equal(failedOf(fakeFailedS({ last: { status: 'failed', error: 'x' } }), { ...p, state: 'ready' }), null);
  assert.equal(failedOf(fakeFailedS({ last: { status: 'failed', error: 'x' } }), { ...p, settings: { paused: true } }), null);
  assert.equal(failedOf(fakeFailedS({ last: { status: 'failed', error: 'x' } }), { ...p, settings: { needCredits: true } }), null);
});

test("P0-1：workStatus 失败时 key='failed'（不再叫 paused），带 retryable；真正暂停 / 等充值仍是 paused", () => {
  const p = { id: 'p1', state: 'making', settings: {} };
  const st = workStatus(fakeFailedS({ last: { status: 'failed', error: 'x', error_code: 'PROVIDER_CONFIG' } }), p);
  assert.deepEqual(st, { key: 'failed', text: '没做下去', failed: true, retryable: false });
  const st2 = workStatus(fakeFailedS({ last: { status: 'failed', error: 'x', error_code: 'PROVIDER_ERROR' } }), p);
  assert.equal(st2.key, 'failed');
  assert.equal(st2.text, '没做下去');
  assert.equal(st2.failed, true);
  assert.equal(st2.retryable, true);
  // 余额不足 / 手动暂停 不受影响
  assert.equal(workStatus(fakeFailedS({}), { ...p, settings: { needCredits: true } }).key, 'paused');
  assert.equal(workStatus(fakeFailedS({}), { ...p, settings: { paused: true } }).key, 'paused');
});

test('P0-1：providerIssues —— mock 永远通过；真实模式缺 key / 存储 / 引擎配置能逐项指出，配齐后为空', () => {
  assert.deepEqual(providerIssues({ providerMode: 'mock' }, {}), [], 'mock 模式永远通过');
  const real = {
    providerMode: 'real',
    llm: { provider: 'qwen', apiKey: '' },
    vision: { provider: 'qwen-vl' },
    video: { providers: ['happywan'], happywan: { apiKey: '', baseUrl: '' }, klingEnabled: true, kling: { accessKey: '', secretKey: '' } },
    storage: { provider: 'local', bucket: '' },
    volc: { ak: '', sk: '' },
    asr: { provider: 'volc', volcAppId: '', volcToken: '' },
    tts: { provider: 'volc' },
    lipsync: { provider: 'volc-mediakit' },
    mediakit: { apiKey: '' },
    image: { provider: 'seedream' },
    ark: { apiKey: '' },
    portrait: { provider: 'volc', libraryEnabled: true },
  };
  const issues = providerIssues(real, { storage: { publicForModels: false } });
  const keys = issues.map((x) => x.key);
  for (const k of ['DASHSCOPE_API_KEY', 'DASHSCOPE_HAPPYWAN_BASE_URL', 'KLING_ACCESS_KEY', 'KLING_SECRET_KEY', 'STORAGE_PROVIDER', 'VOLC_SPEECH_APPID', 'VOLC_SPEECH_TOKEN', 'ARK_API_KEY', 'MEDIAKIT_API_KEY', 'VOLC_ACCESS_KEY_ID', 'VOLC_SECRET_ACCESS_KEY']) {
    assert.ok(keys.includes(k), `应指出缺少 ${k}：${JSON.stringify(issues)}`);
  }
  // 完整配置 → 没有缺口
  const full = {
    ...real,
    llm: { provider: 'qwen', apiKey: 'k1' },
    video: { providers: ['happywan'], happywan: { apiKey: 'k2', baseUrl: 'https://ws123.cn-beijing.maas.aliyuncs.com' }, klingEnabled: true, kling: { accessKey: 'ak', secretKey: 'sk' } },
    storage: { provider: 'tos', bucket: 'bkt' },
    volc: { ak: 'ak', sk: 'sk' },
    asr: { provider: 'volc', volcAppId: 'app', volcToken: 'tok' },
    mediakit: { apiKey: 'mk' },
    ark: { apiKey: 'ark' },
  };
  assert.deepEqual(providerIssues(full, { storage: { publicForModels: true } }), []);
  // HappyWan 用公共 dashscope 域名不算配好（真实模式只支持业务空间专属域名）
  const pub = providerIssues({ ...full, video: { ...full.video, happywan: { apiKey: 'k2', baseUrl: 'https://dashscope.aliyuncs.com' } } }, { storage: { publicForModels: true } });
  assert.ok(pub.some((x) => x.key === 'DASHSCOPE_HAPPYWAN_BASE_URL' && /专属域名/.test(x.message)));
  // 真实模式下本地存储（模型拿不到公网地址）也算缺口
  const localStore = providerIssues({ ...full, storage: { provider: 'local', bucket: '' } }, { storage: { publicForModels: false } });
  assert.ok(localStore.some((x) => x.key === 'STORAGE_PROVIDER'));
});

test('P0-1：/api/health 只透出预检布尔/计数，不泄露密钥名', async () => {
  const { app } = await boot('h');
  const h = (await app.inject({ method: 'GET', url: '/api/health' })).json();
  assert.equal(h.ok, true);
  assert.equal(h.providersReady, true, 'mock 模式配置预检通过');
  assert.equal(h.providerIssueCount, 0);
  assert.ok(!/DASHSCOPE|ARK_API_KEY|MEDIAKIT/i.test(JSON.stringify(h)));
  await app.close();
});

// ———————————————— P0-3 自动合成 ————————————————

test('P0-3：shouldAutoFinalize —— 默认自动；音乐要选时留给用户；已有合成任务不重复排；trustMode 兼容', () => {
  const S = { cfg: { trustMode: false, autoFinalize: true } };
  const sb = { source: { storageKey: 'p/src.mp4', bgmKey: 'p/bgm.m4a', hasAudio: true }, narration: { present: true } };
  const base = { id: 'p1', state: 'making', settings: {}, storyboard: sb };
  const ready = [{ status: 'preview_ready' }, { status: 'preview_ready' }];
  assert.deepEqual(shouldAutoFinalize(S, base, { segments: ready }), { run: true, reason: 'ready' });
  assert.equal(shouldAutoFinalize(S, base, { segments: [{ status: 'preview_ready' }, { status: 'rendering' }] }).run, false);
  assert.equal(shouldAutoFinalize(S, base, { segments: [] }).reason, 'not-ready');
  assert.equal(shouldAutoFinalize(S, base, { segments: ready, activeFinalize: true }).reason, 'active');
  assert.equal(shouldAutoFinalize(S, { ...base, state: 'done' }, { segments: ready }).reason, 'state');
  // 背景音乐要用户选（有口播但没分出伴奏）→ 不自动合成
  const askSb = { source: { storageKey: 'p/src.mp4', hasAudio: true, bgmFallback: '分轨失败' }, narration: { present: true } };
  const ask = shouldAutoFinalize(S, { ...base, storyboard: askSb }, { segments: ready });
  assert.equal(ask.run, false);
  assert.equal(ask.reason, 'music-ask');
  // trustMode 仍然自动合成（配置兼容）；但音乐要选时同样留给用户
  const trust = { cfg: { trustMode: true, autoFinalize: false } };
  assert.deepEqual(shouldAutoFinalize(trust, base, { segments: ready }), { run: true, reason: 'trust' });
  assert.equal(shouldAutoFinalize(trust, { ...base, storyboard: askSb }, { segments: ready }).reason, 'music-ask');
  // 显式关掉自动合成（端到端测试用）
  assert.equal(shouldAutoFinalize({ cfg: { autoFinalize: false, trustMode: false } }, base, { segments: ready }).reason, 'disabled');
});

// ———————————————— P1-5 粘贴链接自动识别 ————————————————

test('P1-5：parseDouyinLink 认 /video/<数字> 与 modal_id=；红狐开着时认短链；解析不出给清晰错误', async () => {
  const off = { useRedfox: () => false };
  const a = await parseDouyinLink(off, 'https://www.douyin.com/video/1234567890123456789');
  assert.deepEqual(a, { id: '1234567890123456789', url: 'https://www.douyin.com/video/1234567890123456789' });
  const b = await parseDouyinLink(off, 'https://www.douyin.com/discover?modal_id=987654321098765432');
  assert.equal(b.id, '987654321098765432');
  assert.equal(b.url, 'https://www.douyin.com/video/987654321098765432');
  await assert.rejects(() => parseDouyinLink(off, '随便粘贴的一句话'), (e) => e.code === ERR.BAD_INPUT && /完整链接/.test(e.message));
  await assert.rejects(() => parseDouyinLink(off, 'https://v.douyin.com/abc123/'), (e) => e.code === ERR.BAD_INPUT && /短链接/.test(e.message));
  // 红狐通道开着：短链跟一次跳转解析出作品 ID
  const fetchImpl = async () => ({ headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://www.douyin.com/video/1111222233334444555' : '') }, url: 'https://v.douyin.com/abc123/' });
  const c = await parseDouyinLink({ useRedfox: () => true }, '复制打开 https://v.douyin.com/abc123/ 看看', { fetchImpl });
  assert.equal(c.id, '1111222233334444555');
  assert.equal(c.url, 'https://www.douyin.com/video/1111222233334444555');
  assert.equal(c.shareUrl, 'https://v.douyin.com/abc123/');
  assert.equal(await resolveDouyinShortLink('https://v.douyin.com/abc123/', fetchImpl), '1111222233334444555');
});

test('P1-5：POST /api/works/from-link 新建作品并选中这条链接（ready），不排找爆款、不扣费；无效链接不建作品', async () => {
  const { app, db, cookie } = await boot('fl');
  const r = await app.inject({ method: 'POST', url: '/api/works/from-link', headers: cookie, payload: { url: 'https://www.douyin.com/video/1234567890123456789' } });
  assert.equal(r.statusCode, 200, r.body);
  const project = r.json().project;
  assert.ok(project && project.id, '返回 { project }');
  assert.equal(project.state, 'ready');
  assert.equal(project.stage, 'benchmarks');
  assert.ok(project.selectedBenchmarkId, '已选中这条对标');
  assert.equal(project.benchmarks.length, 1);
  assert.equal(project.benchmarks[0].status, 'selected');
  assert.equal(project.benchmarks[0].item.id, '1234567890123456789');
  assert.equal(project.briefRaw, '', 'brief 为空字符串');
  assert.equal(db.get('SELECT COUNT(*) n FROM jobs WHERE project_id=?', project.id).n, 0, '没有排任何任务（不找爆款）');
  assert.equal(db.get('SELECT COUNT(*) n FROM cost_ledger WHERE project_id=?', project.id).n, 0, '没有扣费');
  assert.equal(db.get('SELECT COUNT(*) n FROM credit_ledger WHERE account_id=?', 'acc_rb').n, 0, '没有预扣费');
  // 无效链接：400，不新建作品
  const before = db.get('SELECT COUNT(*) n FROM projects').n;
  const bad = await app.inject({ method: 'POST', url: '/api/works/from-link', headers: cookie, payload: { url: 'not a link' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error.message, /完整链接/);
  assert.equal(db.get('SELECT COUNT(*) n FROM projects').n, before, '解析失败不建作品');
  await app.close();
});

// ———————————————— P1-6 视频类型自选 ————————————————

test('P1-6：normalizeVideoType 枚举校验', () => {
  assert.deepEqual(VIDEO_TYPES, ['', 'outfit', 'talk', 'voice', 'product']);
  for (const v of VIDEO_TYPES) assert.equal(normalizeVideoType(v), v);
  assert.equal(normalizeVideoType(undefined), '');
  assert.equal(normalizeVideoType(null), '');
  assert.throws(() => normalizeVideoType('dance'), (e) => e.code === ERR.BAD_INPUT);
});

test('P1-6：PUT /api/projects/:id/video-type 校验并持久化，不限项目状态；projectView 返回 videoType', async () => {
  const { app, db, auth, T } = await boot('vt');
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_vt', 'acc_rb', '作品', '服饰鞋包', '自然流', '', 'douyin', 'make', 0, '{}', 'done', T, T);
  const cookie = { cookie: `lj_session=${auth.createSession('acc_rb')}` };
  const put = (payload) => app.inject({ method: 'PUT', url: '/api/projects/prj_vt/video-type', headers: cookie, payload });
  const r = await put({ videoType: 'outfit' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { ok: true, videoType: 'outfit' });
  const v = (await app.inject({ method: 'GET', url: '/api/projects/prj_vt', headers: cookie })).json().project;
  assert.equal(v.videoType, 'outfit');
  assert.equal(JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_vt').settings).videoType, 'outfit');
  assert.equal((await put({ videoType: 'talk' })).statusCode, 200, '不限制项目状态（done 也能改）');
  assert.equal((await put({ videoType: 'product' })).json().videoType, 'product');
  assert.equal((await put({ videoType: '' })).json().videoType, '', '可以清空');
  const bad = await put({ videoType: 'dance' });
  assert.equal(bad.statusCode, 400);
  assert.equal(JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_vt').settings).videoType, '', '校验失败不写库');
  await app.close();
});

test('P1-6：POST /start 可选 videoType 校验并写入 settings.videoType；非法值 400 且不入制作', async () => {
  const { app, db, auth, T } = await boot('sv');
  for (const id of ['prj_s1', 'prj_s2']) {
    db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, 'acc_rb', id, '服饰鞋包', '自然流', '', 'douyin', 'benchmarks', 1, '{}', 'ready', T, T);
    db.run("INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)",
      `bm_${id}`, id, 'acc_rb', 'douyin', `vid_${id}`, JSON.stringify({ id: `vid_${id}`, title: 't' }), 'selected', T);
    db.run('UPDATE projects SET selected_benchmark_id=? WHERE id=?', `bm_${id}`, id);
  }
  const cookie = { cookie: `lj_session=${auth.createSession('acc_rb')}` };
  const bad = await app.inject({ method: 'POST', url: '/api/projects/prj_s2/start', headers: cookie, payload: { videoType: 'dance' } });
  assert.equal(bad.statusCode, 400);
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_s2').state, 'ready', '非法值不改状态');
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_s2'").n, 0, '非法值不排任务');
  const ok = await app.inject({ method: 'POST', url: '/api/projects/prj_s1/start', headers: cookie, payload: { videoType: 'talk' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().project.videoType, 'talk');
  assert.equal(JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_s1').settings).videoType, 'talk');
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_s1').state, 'making');
  await app.close();
});

test('P1-6：detectLooks 按用户类型加速 —— talk/product 跳过换装检测；outfit 绕过标题预筛；默认行为不变', async () => {
  const shots = [{ index: 0, start: 0, end: 3, duration: 3, keyframes: { first: 'f', mid: 'm', last: 'l' }, vision: { faceVisible: true, outfit: '红色上衣' } }];
  let llmCalls = 0;
  let framesAsked = 0;
  const S = {
    cfg: { vision: { looks: true, looksMaxFrames: 32, looksMinConfidence: 0.6 } },
    tmpDir: () => 'tmp/looks', rmTmp: () => {},
    dataUrlOfKey: async (k) => { framesAsked++; return `url-${k}`; },
    llm: async (c, pid, params) => {
      llmCalls++;
      return { isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: [{ id: 1, desc: '红衣', role: '变装前' }, { id: 2, desc: '白衣', role: '主推' }], frames: params.labels.map((l, i) => ({ label: l, look: i === 0 ? 1 : 2 })) };
    },
  };
  const ctx = { warn: () => {}, log: () => {}, checkCancel: () => {} };
  const call = (videoType) => detectLooks(S, ctx, { item: { title: '普通穿搭分享' }, manifestItem: {}, shots, industry: '服饰鞋包', sourceKey: null, duration: 3, prefix: 'p', videoType });
  // 默认 ''：预筛认为「只有一个有人的短镜头」，不调看穿搭
  const d0 = await call('');
  assert.equal(d0.detected, false);
  assert.equal(d0.skipped, 'rule');
  assert.equal(llmCalls, 0);
  // talk / product：直接跳过换装检测（省掉看图）
  for (const vt of ['talk', 'product']) {
    const r = await call(vt);
    assert.equal(r.detected, false);
    assert.equal(r.skipped, 'videoType');
    assert.match(r.reason, vt === 'talk' ? /口播/ : /商品/);
    assert.equal(llmCalls, 0, `${vt} 不该调看图`);
  }
  // outfit：绕过基于标题的预筛，直接进入换装检测
  const r2 = await call('outfit');
  assert.equal(llmCalls, 1, 'outfit 直接进入换装检测');
  assert.ok(framesAsked > 0, '送了帧给 AI 看');
  assert.equal(r2.detected, true, '识别结果仍以看图结果为准');
  assert.equal(r2.prefilter, '用户选的是卡点变装');
});
