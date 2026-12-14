// 补充说明 2：@ 提及解析、目标与语速推断、小样段状态文案；2026-12-08 拍板：确认前不花钱、形象预览默认关。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBrief, mentionToken, inferGoal, speedDelta } from '../src/mentions.js';
import { segmentStatus, workStatus } from '../src/routes/works.js';
import { makeFlow } from '../src/pipeline/flow.js';

test('@ 提及：解析出产品/人物/声音/场景/文案，给 AI 的文字只留 @名称', () => {
  const raw = `想要温柔一点 ${mentionToken('product', 'prd_1', '和田玉手镯')} 用 ${mentionToken('person', 'ptr_1', '小雅')} 的脸，${mentionToken('voice', 'clone:ptr_2', '阿珍的声音')}`;
  const { text, mentions } = parseBrief(raw);
  assert.equal(text, '想要温柔一点 @和田玉手镯 用 @小雅 的脸，@阿珍的声音');
  assert.deepEqual(mentions.products, [{ id: 'prd_1', name: '和田玉手镯' }]);
  assert.deepEqual(mentions.persons, [{ id: 'ptr_1', name: '小雅' }]);
  assert.deepEqual(mentions.voices, [{ id: 'clone:ptr_2', name: '阿珍的声音' }]);
  assert.deepEqual(parseBrief('').mentions, { products: [], persons: [], voices: [], scenes: [], scripts: [] });
  // 2026-12-09 决定 3：@场景 / @文案 也要认出来
  const m2 = parseBrief(`在这儿拍 ${mentionToken('scene', 'ast_9', '通勤卧室梳妆台')}，念 ${mentionToken('script', 'sl_3', '我的口播稿')}`).mentions;
  assert.deepEqual(m2.scenes, [{ id: 'ast_9', name: '通勤卧室梳妆台' }]);
  assert.deepEqual(m2.scripts, [{ id: 'sl_3', name: '我的口播稿' }]);
});

test('不让客户选目标：从补充需求粗判；语速一句话调整', () => {
  assert.equal(inferGoal('引导大家加微信私信领取'), '转私域');
  assert.equal(inferGoal('直播间带货用'), '付费流');
  assert.equal(inferGoal(''), '自然流');
  assert.equal(speedDelta('语速快一点'), 0.1);
  assert.equal(speedDelta('说得太快了，慢一点'), -0.1);
  assert.equal(speedDelta('换个声音'), 0);
});

test('小样段状态：好了 / 新出炉 / 制作中 / 还没开始 / 按你的要求重做中 / 等充值后继续', () => {
  const t = Date.now();
  assert.equal(segmentStatus({ status: 'preview_ready', updated_at: t - 10e3 }, t).text, '新出炉');
  assert.equal(segmentStatus({ status: 'preview_ready', updated_at: t - 600e3 }, t).text, '好了');
  assert.equal(segmentStatus({ status: 'rendering' }).text, '制作中');
  assert.equal(segmentStatus({ status: 'rendering', redo: 1 }).text, '按你的要求重做中');
  assert.equal(segmentStatus({ status: 'pending' }).text, '还没开始');
  assert.equal(segmentStatus({ status: 'pending', extra_prompt: '近一点' }).text, '还没开始 · 会按你的要求做');
  assert.equal(segmentStatus({ status: 'waiting_credits' }).text, '等充值后继续');
});

/** flow 的最小依赖：cfg / project / queue / db（active() 查任务用） */
function fakeFlow({ lookbookEnabled, project }) {
  const S = {
    cfg: { lookbook: { enabled: lookbookEnabled } },
    project: () => project,
    queue: { enqueue: (x) => ({ id: 'job_1', ...x }), get: (id) => ({ id, status: 'queued' }) },
    db: { get: () => null },
  };
  return makeFlow(S);
}

test('确认页之前不花钱：形象预览开关关着时 lookbookIfReady 不出任务', () => {
  const ready = { id: 'p1', storyboard: { source: {} }, lookbook: {}, person: { portraitId: 'ptr_1' }, product: {} };
  assert.equal(fakeFlow({ lookbookEnabled: false, project: ready }).lookbookIfReady('p1'), null, '开关默认关，一张图都不出');
  // 开关打开才恢复原来的行为
  assert.equal(fakeFlow({ lookbookEnabled: true, project: ready }).lookbookIfReady('p1')?.id, 'job_1');
  // 开关开着但还没看完原视频 / 已经出过了，也不出
  assert.equal(fakeFlow({ lookbookEnabled: true, project: { ...ready, storyboard: null } }).lookbookIfReady('p1'), null);
  assert.equal(fakeFlow({ lookbookEnabled: true, project: { ...ready, lookbook: { key: 'k' } } }).lookbookIfReady('p1'), null);
});

test('作品状态：确认页说「等你确认要求」', () => {
  assert.equal(workStatus({}, { state: 'ready' }).text, '等你确认要求');
  assert.equal(workStatus({}, { state: 'choosing' }).text, '等你选爆款');
});

// —— R9-6 ——
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, now } from '../src/db/index.js';
import { makeServices, briefClearPatch } from '../src/services.js';

/** 能看任务表的假 S（给 after / stopFind 用） */
function flowWithJobs({ lookbookEnabled = false, project = {}, jobs = [] } = {}) {
  const enq = [], cancelled = [], bridgeCalls = [], progress = [];
  const S = {
    cfg: { lookbook: { enabled: lookbookEnabled } },
    project: () => project,
    queue: {
      enqueue: (x) => { enq.push(x); return { id: `job_${enq.length}`, ...x }; },
      get: (id) => ({ id, status: 'queued' }),
      cancel: (id) => cancelled.push(id),
    },
    db: {
      get: (sql, ...args) => (args.includes('lookbook') ? (jobs.find((x) => x.type === 'lookbook') || null) : null),
      all: () => jobs,
      run: () => {},
    },
    bridge: { call: (...a) => { bridgeCalls.push(a); return Promise.resolve(); } },
    setFindProgress: (id, patch) => progress.push(patch),
    patchSettings: () => {},
  };
  return { flow: makeFlow(S), enq, cancelled, bridgeCalls, progress };
}

test('R9-6：plan_keywords 之后只有还在找（finding）才自动开找对标', async () => {
  const ready = { id: 'p1', state: 'ready', auto_mode: 1, keywords: [{ text: '手镯' }] };
  const a = flowWithJobs({ project: ready });
  await a.flow.after('plan_keywords', { project_id: 'p1' });
  assert.deepEqual(a.enq, [], '客户已经选好了就不再开找对标');
  const finding = flowWithJobs({ project: { ...ready, state: 'finding' } });
  await finding.flow.after('plan_keywords', { project_id: 'p1' });
  assert.deepEqual(finding.enq.map((x) => x.type), ['find_benchmarks']);
});

test('R9-6：stopFind 取消找爆款两类任务，并尽力通知客户端 find.end 释放会话锁', () => {
  const jobs = [{ id: 'j1', type: 'plan_keywords', status: 'running', payload: null }, { id: 'j2', type: 'find_benchmarks', status: 'running', payload: { platformAccountId: 'pa1' } }];
  const f = flowWithJobs({ project: { id: 'p1', account_id: 'a1', platform: 'douyin' }, jobs });
  assert.equal(f.flow.stopFind('p1'), 2);
  assert.deepEqual(f.cancelled, ['j1', 'j2']);
  assert.equal(f.bridgeCalls.length, 1);
  assert.equal(f.bridgeCalls[0][1], 'find.end');
  assert.equal(f.bridgeCalls[0][2].sessionId, 'j2');
  assert.equal(f.bridgeCalls[0][2].accountId, 'pa1', '客户端要求的字段名是 accountId（取自任务的 platformAccountId）');
});

test('R9-6：形象预览开关打开时才会出（已出过 / 没人没货 / 正在出都不排）', () => {
  const base = { id: 'p1', storyboard: { source: {} }, lookbook: {}, person: {}, product: { productId: 'prd_1' } };
  const run = (opts) => { const f = flowWithJobs({ lookbookEnabled: true, ...opts }); f.flow.lookbookIfReady('p1'); return f.enq.map((x) => x.type); };
  assert.deepEqual(run({ project: base }), ['lookbook']);
  assert.deepEqual(run({ project: { ...base, person: {}, product: {} } }), [], '没有人也没货就不出');
  assert.deepEqual(run({ project: base, jobs: [{ id: 'lb', type: 'lookbook', status: 'running' }] }), [], '正在出就不重复排');
});

/** 一个最小的 services（只测 applyBrief）：内存库 + 空 provider */
function svc() {
  const db = openDb(mkdtempSync(join(tmpdir(), 'lj-svc-')), { filename: ':memory:' });
  db.run("INSERT INTO accounts(id,email,password_hash,credits,created_at) VALUES('a1','a@x','h',0,?)", now());
  const S = makeServices({ cfg: { dataDir: mkdtempSync(join(tmpdir(), 'lj-svc-')), providerMode: 'mock' }, db, queue: { on() {} }, billing: {}, bridge: { bus: { on() {} } }, providers: { tts: { voices: [] } } });
  return { db, S };
}

test('R9-6：确认页删掉 @ 之后就真的去掉上次 @ 进来的产品 / 人物 / 声音', () => {
  const { db, S } = svc();
  db.run("INSERT INTO products(id,account_id,name,asset_ids,created_at,updated_at) VALUES('prd_1','a1','和田玉手镯','[]',?,?)", now(), now());
  db.run("INSERT INTO products(id,account_id,name,asset_ids,created_at,updated_at) VALUES('prd_2','a1','白玉手串','[]',?,?)", now(), now());
  const seed = (mentions) => {
    db.run('DELETE FROM projects');
    db.run(`INSERT INTO projects(id,account_id,name,brief,platform,stage,settings,product,person,state,mentions,created_at,updated_at) VALUES('p1','a1','x','','douyin','benchmarks',?,?,?,'ready',?,?,?)`,
      { voiceId: 'clone:ptr_1' }, { productId: 'prd_1', assetIds: [] }, { portraitId: 'ptr_1' }, mentions, now(), now());
  };
  const prev = { products: [{ id: 'prd_1' }], persons: [{ id: 'ptr_1' }], voices: [] };

  // ① 上次 @产品 + @人物（带克隆声音），这次全删
  seed(prev);
  S.applyBrief('p1', '想要温柔一点', { clearMissing: true });
  let p = S.project('p1');
  assert.deepEqual(p.product, {}, '产品被删掉了');
  assert.equal(p.person?.portraitId, undefined, '人物被删掉了');
  assert.equal(p.settings.voiceId, undefined, '跟着人物带出来的克隆声音也去掉了');

  // ② 换成另一个 @产品 → 换成新的，不是清空
  seed(prev);
  S.applyBrief('p1', `要 ${mentionToken('product', 'prd_2', '白玉手串')}`, { clearMissing: true });
  p = S.project('p1');
  assert.equal(p.product.productId, 'prd_2');

  // ③ clearMissing=false → 什么都不清
  seed(prev);
  S.applyBrief('p1', '想要温柔一点', { clearMissing: false });
  p = S.project('p1');
  assert.equal(p.product.productId, 'prd_1');
  assert.equal(p.person.portraitId, 'ptr_1');

  // ④ 产品来自别处（不是 @ 进来的）→ 不清
  db.run('DELETE FROM projects');
  db.run(`INSERT INTO projects(id,account_id,name,brief,platform,stage,settings,product,person,state,mentions,created_at,updated_at) VALUES('p1','a1','x','','douyin','benchmarks',?,?,?,'ready',?,?,?)`,
    {}, { productId: 'prd_1', assetIds: [] }, {}, {}, now(), now());
  S.applyBrief('p1', '', { clearMissing: true });
  p = S.project('p1');
  assert.equal(p.product.productId, 'prd_1', '不是 @ 进来的产品不动');
});

test('R9-6：briefClearPatch 只清上一次 @ 带进来的东西', () => {
  const project = { product: { productId: 'prd_1' }, person: { portraitId: 'ptr_1' }, settings: { voiceId: 'sys_1' } };
  const prev = { products: [{ id: 'prd_1' }], persons: [{ id: 'ptr_1' }], voices: [{ id: 'sys_1' }] };
  assert.deepEqual(briefClearPatch(prev, project, { products: [], persons: [], voices: [] }), { product: {}, person: null, voiceId: null });
  assert.deepEqual(briefClearPatch({}, project, { products: [], persons: [], voices: [] }), {}, '上次没有 @ 就什么都不清');
  assert.deepEqual(briefClearPatch(prev, project, { products: [{ id: 'prd_1' }], persons: [], voices: [] }), { person: null, voiceId: null }, '产品还在就不清产品；上次 @ 的声音这次没了就清');
  assert.deepEqual(briefClearPatch(prev, { ...project, settings: { voiceId: 'other' } }, { products: [], persons: [], voices: [] }), { product: {}, person: null }, '声音不是那次 @ 进来的就不动');
});
