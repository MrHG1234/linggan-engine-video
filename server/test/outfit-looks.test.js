// 2026-12-17 客户反馈：卡点变装原片有两套衣服，客户只有一件产品，成片两套都换成同一件，看不出换装。
// 这里守住：
//   1) @ 的产品全部保留（以前只取第 1 个）；按 @ 顺序给每套对上产品，变装前那套默认普通衣服
//   2) 生成每一段时按这一段对应的那一套取产品：参考图、提示词、自动检查都按段
//   3) 换装硬切处不接上一段末帧（否则会把上一套衣服带进来）
//   4) 产品不够时 make 停在 wait_reason='looks'，一分做视频的钱都不花；客户选好后接着做
//   5) PUT /looks 的校验；开始做视频后锁住，再改只重做穿那几套的段
//   6) 找爆款：@ 了 2 件以上时不再给变装视频扣分
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const T = Date.now();
async function boot(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-look${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  delete process.env.QC_MAX_RERENDER;
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_lk', 'lk@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), T);
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_other', 'o@example.com', '别家', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), T);
  const { synthImage } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-lookimg-'));
  for (const [id, name, color, acc] of [['prd_a', '米白两件套', 'white', 'acc_lk'], ['prd_b', '黑色吊带裙', 'black', 'acc_lk'], ['prd_x', '别人的裙子', 'red', 'acc_other']]) {
    const f = await synthImage(join(dir, `${id}.jpg`), { color, width: 120, height: 160 });
    const key = `acc/${acc}/assets/${id}.jpg`;
    await S.putFile(key, f);
    db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', `ast_${id}`, acc, 'product', name, key, 'image/jpeg', T);
    db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', id, acc, name, '', id === 'prd_a' ? '米白、蕾丝' : '', JSON.stringify([`ast_${id}`]), T, T);
  }
  return app;
}
const looksOf = (roles = ['主推', '主推']) => ({
  detected: true, kind: '卡点变装', confidence: 0.9,
  items: roles.map((role, i) => ({ id: i + 1, desc: i === 0 ? '浅色针织开衫+长裙' : '黑色吊带短裙', role, ranges: i === 0 ? [[0, 8]] : [[8, 16]], seconds: 8, shotIndexes: [i], thumbKey: null, approx: false })),
  changes: [{ at: 8, from: 1, to: 2, approx: false }],
  runs: [{ look: 1, start: 0, end: 8, approx: false }, { look: 2, start: 8, end: 16, approx: false }],
});
function seedProject(db, { brief = '', looks = looksOf(), state = 'making' } = {}) {
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_lk', 'acc_lk', 'lk', '服饰鞋包', '自然流', brief, 'douyin', 'make', 0, '{}', state, T, T);
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 16 }, shots: [], texts: [], looks, narration: { present: false, reason: '只有音乐' } }), 'prj_lk');
  for (const [i, s, e, look] of [[0, 0, 8, 1], [1, 8, 16, 2]]) {
    db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,has_face,updated_at,look_spans) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      `seg_${i}`, 'prj_lk', i, s, e, e - s, 'pending', '[]', '{}', `acc/acc_lk/proj/prj_lk/seg${i}.mp4`, 0, T, JSON.stringify([{ look, start: s, end: e }]));
  }
}
const A = '@[米白两件套](product:prd_a)';
const B = '@[黑色吊带裙](product:prd_b)';

test('LOOK-1：@ 的产品全部保留；按 @ 顺序对位；变装前那套默认普通衣服；不够时不对', async () => {
  const app = await boot('1');
  const { db, services: S } = app.ctx;
  seedProject(db);
  S.applyBrief('prj_lk', `穿这两件 ${A} ${B}`);
  const p = S.project('prj_lk');
  assert.equal(p.product.productId, 'prd_a', '主产品仍是第 1 个');
  assert.deepEqual(S.mentionedProducts(p).map((x) => x.productId), ['prd_a', 'prd_b'], '第 2 个 @ 的产品不再被丢掉');
  const map = S.autoMapLooks('prj_lk');
  assert.deepEqual(map.items, { 1: { kind: 'product', productId: 'prd_a' }, 2: { kind: 'product', productId: 'prd_b' } });
  assert.equal(map.source, 'auto');

  // 只 @ 了 1 件、要 2 件：不自动对
  db.run('UPDATE projects SET look_map=NULL WHERE id=?', 'prj_lk');
  S.applyBrief('prj_lk', `穿这件 ${A}`);
  assert.equal(S.autoMapLooks('prj_lk'), null);
  // 「全部用这一件做」
  assert.deepEqual(S.autoMapLooks('prj_lk', { force: true }).items, { 1: { kind: 'product', productId: 'prd_a' }, 2: { kind: 'product', productId: 'prd_a' } });

  // 第 1 套是变装前：1 件就够，第 1 套保持普通衣服
  db.run('UPDATE projects SET look_map=NULL, storyboard=json_set(storyboard, \'$.looks\', json(?)) WHERE id=?', JSON.stringify(looksOf(['变装前', '主推'])), 'prj_lk');
  assert.deepEqual(S.autoMapLooks('prj_lk').items, { 1: { kind: 'plain' }, 2: { kind: 'product', productId: 'prd_a' } });
  // 别人的产品 @ 进来也不算
  S.applyBrief('prj_lk', `${A} @[别人的裙子](product:prd_x)`);
  assert.deepEqual(S.mentionedProducts(S.project('prj_lk')).map((x) => x.productId), ['prd_a']);
  await app.close();
});

test('LOOK-2：按段取产品——第 2 段的参考图、提示词、自动检查都是黑色吊带裙；普通衣服段不放产品图；换装处不接末帧', async () => {
  const app = await boot('2');
  const { db, services: S, queue } = app.ctx;
  seedProject(db, { brief: `${A} ${B}` });
  S.applyBrief('prj_lk', `${A} ${B}`);
  S.autoMapLooks('prj_lk');
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler, segmentLookPlan, buildPrompt, outfitBreakBefore } = await import('../src/pipeline/render.js');
  const { productRefs, lookPlanOf } = await import('../src/pipeline/assets.js');
  const { synthVideo } = await import('@lj/media');
  const p = S.project('prj_lk');
  const { segRow } = await import('../src/pipeline/render.js');
  const s1 = segRow(S, 'seg_1');
  assert.deepEqual(lookPlanOf(S, p, s1).map((x) => [x.look, x.start, x.end, x.product.productId]), [[2, 0, 8, 'prd_b']], '时间相对这一段');
  const refs = await productRefs(S, p, mkdtempSync(join(tmpdir(), 'lj-r-')), 4, s1);
  assert.deepEqual(refs.map((x) => x.productName), ['黑色吊带裙']);
  assert.equal(outfitBreakBefore(S, p, s1), true, '第 2 段开头换了一套');
  assert.equal(outfitBreakBefore(S, p, segRow(S, 'seg_0')), false);

  const vid = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-lkv-')), 'g.mp4'), { scenes: [{ dur: 2, color: 'gray' }], width: 180, height: 320, audio: 'none' });
  S.modelUrl = async (k) => 'mock://' + k;
  const engine = S.providers.video.primary;
  const subs = [];
  engine.submit = async (x) => { subs.push(x); return { taskId: 't' + subs.length }; };
  engine.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(vid).href });
  const qcs = [];
  const llm0 = S.llm;
  S.llm = async (ctx, task, params, opts) => {
    if (task === 'qc') { qcs.push({ params, images: (opts.images || []).map((x) => x.label) }); return { productScore: 0.9, faceScore: 0.9, defectScore: 0.9, hardFail: false, issues: [], summary: 'ok' }; }
    if (task === 'videoPromptOptimize') return { prompt: '' };
    return llm0(ctx, task, params, opts);
  };
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_lk', projectId: 'prj_lk', payload: { projectId: 'prj_lk', segmentId: 'seg_1', candidates: 1, relayKey: 'acc/acc_lk/x_last.jpg' } });
  await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.equal(subs.length, 1);
  assert.equal(subs[0].images.length, 1, '只放黑色吊带裙这一张图，没有上一段末帧');
  const cand = db.get("SELECT request FROM candidates WHERE segment_id='seg_1'");
  const req = JSON.parse(cand.request);
  assert.match(req.draftPrompt, /黑色吊带裙/);
  assert.doesNotMatch(req.draftPrompt, /米白两件套/);
  assert.equal(req.relayKey, null, '换装硬切处不接末帧');
  assert.equal(qcs[0].params.productName, '黑色吊带裙');
  assert.ok(qcs[0].images.some((l) => l.includes('黑色吊带裙')));
  assert.ok(S.project('prj_lk').look_map.lockedAt, '开始做视频后锁住');

  // 一段里先后两套（快切）：提示词逐个时间段写清楚
  const plan2 = [{ start: 0, end: 0.6, name: '米白两件套', productIdx: 0 }, { start: 0.6, end: 1.2, name: '黑色吊带裙', productIdx: 1 }, { start: 1.2, end: 4, name: '', productIdx: null }];
  const eng = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '编辑' };
  const txt = buildPrompt({ engine: eng, person: { mode: 'none' }, products: [{ productIdx: 0 }, { productIdx: 1 }], relay: null, productName: '米白两件套、黑色吊带裙', lookPlan: plan2 });
  assert.match(txt, /0~0\.6秒：人物穿@图片1中的米白两件套/);
  assert.match(txt, /0\.6~1\.2秒：人物穿@图片2中的黑色吊带裙/);
  assert.match(txt, /1\.2~4秒：人物穿着保持@视频1里的日常风格/);
  // 整段普通衣服
  const plain = buildPrompt({ engine: eng, person: { mode: 'none' }, products: [], relay: null, productName: '', lookPlan: [{ start: 0, end: 8, name: '', productIdx: null }] });
  assert.match(plain, /变装前的状态/);
  assert.doesNotMatch(plain, /另一款/);
  // 两套选了同一件：合并成一段，不写「换装」
  db.run('UPDATE projects SET look_map=? WHERE id=?', JSON.stringify({ items: { 1: { kind: 'product', productId: 'prd_a' }, 2: { kind: 'product', productId: 'prd_a' } }, confirmedAt: T }), 'prj_lk');
  db.run("UPDATE segments SET look_spans=? WHERE id='seg_0'", JSON.stringify([{ look: 1, start: 0, end: 4 }, { look: 2, start: 4, end: 8 }]));
  assert.equal(segmentLookPlan(S, S.project('prj_lk'), segRow(S, 'seg_0')).length, 1);
  // 老数据（没有 look_spans）：照旧用主产品
  db.run("UPDATE segments SET look_spans=NULL WHERE id='seg_0'");
  assert.equal(lookPlanOf(S, S.project('prj_lk'), segRow(S, 'seg_0')), null);
  await app.close();
});

test('LOOK-3：产品不够 → make 停在等你选（不扣做视频的钱）；PUT /looks 选好后接着做；够了就自动对好不停', async () => {
  const app = await boot('3');
  const { db, services: S, queue, auth } = app.ctx;
  seedProject(db, { brief: A });
  S.applyBrief('prj_lk', A);
  const { makeContext, WaitSignal } = await import('../src/queue/index.js');
  const { makeHandler } = await import('../src/pipeline/make.js');
  const { projectView } = await import('../src/routes/index.js');
  const job = queue.enqueue({ type: 'make', accountId: 'acc_lk', projectId: 'prj_lk', payload: { projectId: 'prj_lk' } });
  const err = await makeHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (e) => e);
  assert.ok(err instanceof WaitSignal, String(err));
  assert.equal(err.reason, 'looks');
  queue.setWaiting(job.id, err.reason);
  assert.equal(S.project('prj_lk').settings.needLooks, true);
  assert.equal(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_lk' AND kind='video'").n, 0, '一分做视频的钱都没花');
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_lk' AND type IN ('render','write_script')").n, 0, '文案、生成都没开始');
  const v = await projectView(S, 'prj_lk');
  assert.equal(v.looks.waiting, true);
  assert.equal(v.looks.need, 2);
  assert.equal(v.looks.have, 1);
  assert.deepEqual(v.segments.map((s) => s.looks.map((x) => x.label)), [['第 1 套'], ['第 2 套']]);

  const cookie = { cookie: `lj_session=${auth.createSession('acc_lk')}` };
  const putLooks = (payload) => app.inject({ method: 'PUT', url: '/api/projects/prj_lk/looks', headers: cookie, payload });
  assert.equal((await putLooks({ items: { 1: { kind: 'product', productId: 'prd_a' } } })).statusCode, 400, '第 2 套还没选');
  assert.equal((await putLooks({ items: { 1: { kind: 'product', productId: 'prd_a' }, 2: { kind: 'product', productId: 'prd_x' } } })).statusCode, 400, '别人的产品');
  assert.equal((await putLooks({ items: { 9: { kind: 'plain' } } })).statusCode, 400, '没有这一套');
  assert.equal((await putLooks({ items: { 1: { kind: 'plain' }, 2: { kind: 'plain' } } })).statusCode, 400, '至少一套穿产品');
  assert.equal(S.project('prj_lk').look_map, null, '校验没过不写库');
  const ok = await putLooks({ items: { 1: { kind: 'product', productId: 'prd_a' }, 2: { kind: 'product', productId: 'prd_b' } } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(queue.get(job.id).status, 'queued', '停着的调度任务接着做');
  const p = S.project('prj_lk');
  assert.equal(p.look_map.source, 'customer');
  assert.equal(p.settings.needLooks, false);
  assert.equal(ok.json().project.looks.items[1].binding.name, '黑色吊带裙');

  // 已经开始做视频（锁住）：不带 redo 改 → 409；带 redo → 只重做穿第 2 套的那一段
  db.run('UPDATE projects SET look_map=json_set(look_map, \'$.lockedAt\', ?) WHERE id=?', T, 'prj_lk');
  db.run("UPDATE segments SET status='preview_ready'");
  assert.equal((await putLooks({ items: { 2: { kind: 'plain' } } })).statusCode, 409);
  const r = await putLooks({ items: { 2: { kind: 'product', productId: 'prd_a' } }, redo: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().redo, 1);
  assert.deepEqual(db.all('SELECT status FROM segments ORDER BY idx').map((x) => x.status), ['preview_ready', 'rendering'], '只重做穿第 2 套的那段（单独排一个重做任务）');
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE type='render_segment' AND json_extract(payload,'$.segmentId')='seg_1'").n, 1);
  // 不是变装视频：不让选
  db.run('UPDATE projects SET storyboard=json_set(storyboard, \'$.looks\', json(?)) WHERE id=?', JSON.stringify({ detected: false }), 'prj_lk');
  assert.equal((await putLooks({ allSame: 'prd_a' })).statusCode, 400);
  await app.close();
});

test('LOOK-4：@ 的产品够 → make 自动对好，不停下来', async () => {
  const app = await boot('4');
  const { db, services: S, queue } = app.ctx;
  seedProject(db, { brief: `${A} ${B}` });
  S.applyBrief('prj_lk', `${A} ${B}`);
  const { makeContext, WaitSignal } = await import('../src/queue/index.js');
  const { makeHandler } = await import('../src/pipeline/make.js');
  const job = queue.enqueue({ type: 'make', accountId: 'acc_lk', projectId: 'prj_lk', payload: { projectId: 'prj_lk' } });
  const err = await makeHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (e) => e);
  assert.ok(!(err instanceof WaitSignal && err.reason === 'looks'), '不该停下来等选');
  const p = S.project('prj_lk');
  assert.equal(p.look_map.source, 'auto');
  assert.equal(p.look_map.items[2].productId, 'prd_b');
  assert.ok(!p.settings.needLooks);
  await app.close();
});

test('LOOK-5：找爆款打分——只 @ 了 1 件照旧给变装视频扣分；@ 了 2 件以上不扣', async () => {
  const { heuristicSwap } = await import('../src/pipeline/find.js');
  const c = { title: '一秒卡点变装', durationSec: 20 };
  assert.equal(heuristicSwap(c), 0.55);
  assert.equal(heuristicSwap(c, { productCount: 1 }), 0.55);
  assert.equal(heuristicSwap(c, { productCount: 2 }), 0.8);
  assert.equal(heuristicSwap({ title: '情侣合集 变装', durationSec: 20 }, { productCount: 2 }), 0.55, '合集类照旧扣分');
});

test('LOOK-6：看原视频——像不像换装先免费判；不像就不调「看穿搭」', async () => {
  const { PROMPTS } = await import('../src/prompts/index.js');
  assert.ok(PROMPTS.looks.customerLabel, '看穿搭要有客户看得懂的扣费说明');
  const built = PROMPTS.looks.build({ title: 't', durationSec: 10, shotCount: 2, outfits: [{ index: 0, start: 0, end: 5, outfit: 'A' }], labels: ['#0 2.5s'] });
  assert.match(built.user, /#0 2\.5s/);
  const a = PROMPTS.analysis.build({ goal: '自然流', item: {}, shots: [], transcript: [], durationSec: 16, looks: looksOf() });
  assert.match(a.user, /在 8\.0s 换装/);
  const qc = PROMPTS.qc.build({ productName: '', hasPerson: false, hasProduct: false, noProduct: true });
  assert.match(qc.system, /变装前的状态/);
  const sc = PROMPTS.segmentContract.build({ productName: 'A', segments: [{ index: 0, start: 0, end: 8, duration: 8, shots: [], looks: [{ start: 0, end: 8, original: '浅色开衫', product: '黑色吊带裙' }] }] });
  assert.match(sc.user, /这是一条变装视频/);
  assert.match(sc.user, /原片穿「浅色开衫」→ 换成客户的「黑色吊带裙」/);
});

test('LOOK-7：背景和人物——不选就保留原视频；@场景 带进背景图；PUT /refs 校验；开始做后改要重做；背景图按段发给模型', async () => {
  const app = await boot('7');
  const { db, services: S, queue, auth } = app.ctx;
  seedProject(db, { looks: { detected: false } });
  const { synthImage, synthVideo } = await import('@lj/media');
  const f = await synthImage(join(mkdtempSync(join(tmpdir(), 'lj-sc-')), 'scene.jpg'), { color: 'blue', width: 160, height: 120 });
  await S.putFile('acc/acc_lk/assets/scene.jpg', f);
  db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', 'ast_scene', 'acc_lk', 'scene', '卧室', 'acc/acc_lk/assets/scene.jpg', 'image/jpeg', T);
  db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', 'ast_sc_x', 'acc_other', 'scene', '别人的', 'acc/acc_other/x.jpg', 'image/jpeg', T);
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", 'prt_me', 'acc_lk', 'person', '小雅', 'pending', '[]', T, T);
  const { projectView } = await import('../src/routes/index.js');
  // @场景 → 背景参考图；删掉 @ → 清掉
  S.applyBrief('prj_lk', `${A} @[卧室](scene:ast_scene)`);
  assert.equal(S.project('prj_lk').settings.sceneRef.assetId, 'ast_scene');
  S.applyBrief('prj_lk', A, { clearMissing: true });
  assert.equal(S.project('prj_lk').settings.sceneRef, undefined);
  assert.equal((await projectView(S, 'prj_lk')).sceneRef, null, '没选 = 保留原视频背景');

  const cookie = { cookie: `lj_session=${auth.createSession('acc_lk')}` };
  const putRefs = (payload) => app.inject({ method: 'PUT', url: '/api/projects/prj_lk/refs', headers: cookie, payload });
  assert.equal((await putRefs({ scene: 'ast_sc_x' })).statusCode, 400, '别人的背景图');
  assert.equal((await putRefs({ person: 'prt_nobody' })).statusCode, 400);
  assert.equal((await putRefs({})).statusCode, 400);
  const ok = await putRefs({ scene: 'ast_scene', person: 'prt_me' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().project.sceneRef.name, '卧室');
  assert.equal(S.project('prj_lk').person.portraitId, 'prt_me');

  // 生成时：背景图跟在产品图后面发给模型，提示词写「背景换成」
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  db.run('UPDATE projects SET person=NULL WHERE id=?', 'prj_lk');
  S.applyBrief('prj_lk', A);
  S.updateProject('prj_lk', { settings: { ...S.project('prj_lk').settings, sceneRef: { assetId: 'ast_scene', source: 'card' } } });
  const vid = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-scv-')), 'g.mp4'), { scenes: [{ dur: 2, color: 'gray' }], width: 180, height: 320, audio: 'none' });
  S.modelUrl = async (k) => 'mock://' + k;
  const engine = S.providers.video.primary;
  const subs = [];
  engine.submit = async (x) => { subs.push(x); return { taskId: 't' + subs.length }; };
  engine.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(vid).href });
  const llm0 = S.llm;
  S.llm = async (ctx, task, params, opts) => (task === 'qc' ? { productScore: 0.9, faceScore: 0.9, defectScore: 0.9, hardFail: false, issues: [], summary: 'ok' } : task === 'videoPromptOptimize' ? { prompt: '' } : llm0(ctx, task, params, opts));
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_lk', projectId: 'prj_lk', payload: { projectId: 'prj_lk', segmentId: 'seg_0', candidates: 1 } });
  await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.equal(subs[0].images.length, 2, '产品图 + 背景图');
  const req = JSON.parse(db.get("SELECT request FROM candidates WHERE segment_id='seg_0'").request);
  assert.match(req.draftPrompt, /把@视频1的背景换成@图片2中的场景/);
  assert.match(req.draftPrompt, /保持@视频1中的人物（长相、发型、体型）/, '没选人物 → 保留原视频里的人');
  assert.doesNotMatch(req.draftPrompt, /另一位模特/);

  // 第 1 段已经做好：再换背景要带 redo，只重做已经开始过的段
  assert.equal((await putRefs({ scene: null })).statusCode, 409);
  const r = await putRefs({ scene: null, redo: true });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().redo, 1);
  assert.equal(r.json().project.sceneRef, null);
  assert.deepEqual(db.all('SELECT status FROM segments ORDER BY idx').map((x) => x.status), ['rendering', 'pending']);
  await app.close();
});

test('LOOK-8：背景不选 = 换成相近场景（默认）；选「保持原视频的背景」才不变；选了背景图按图换', async () => {
  const app = await boot('8');
  const { db, services: S, auth } = app.ctx;
  seedProject(db, { looks: { detected: false } });
  const { sceneModeOf, buildPrompt } = await import('../src/pipeline/render.js');
  const { PROMPTS } = await import('../src/prompts/index.js');
  const engine = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '编辑' };
  const draft = (mode) => buildPrompt({ engine, person: { mode: 'none', images: [] }, products: [{}], relay: null, productName: '裙子', sceneMode: mode });
  assert.equal(sceneModeOf(S, S.project('prj_lk')), 'similar', '默认换相近场景');
  assert.match(draft(sceneModeOf(S, S.project('prj_lk'))), /背景换成与@视频1同类型、氛围相近的场景/);
  assert.doesNotMatch(draft('similar'), /背景场景不变/);
  assert.match(PROMPTS.segmentContract.build({ productName: 'A', segments: [] }).system, /换成与原片同类型、氛围相近/);
  const cookie = { cookie: `lj_session=${auth.createSession('acc_lk')}` };
  const r = await app.inject({ method: 'PUT', url: '/api/projects/prj_lk/refs', headers: cookie, payload: { scene: 'keep' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().project.sceneKeep, true);
  assert.equal(sceneModeOf(S, S.project('prj_lk')), 'keep');
  assert.match(draft('keep'), /背景场景不变/);
  assert.match(PROMPTS.segmentContract.build({ productName: 'A', segments: [], sceneKeep: true }).system, /保持原片的背景不变/);
  // 改回默认
  const r2 = await app.inject({ method: 'PUT', url: '/api/projects/prj_lk/refs', headers: cookie, payload: { scene: null } });
  assert.equal(r2.json().project.sceneKeep, false);
  assert.equal(sceneModeOf(S, S.project('prj_lk')), 'similar');
  await app.close();
});
