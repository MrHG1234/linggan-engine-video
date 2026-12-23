// 2026-12-23 D100（用户定）：
//   ① 选好对标进确认页、原视频存好后系统自动识别视频类型（卡点变装 / 出镜口播 / 商品换物），确认页自动选好，用户可以改；
//      有人对着镜头说话的就是出镜口播；费用平台承担、不扣积分；没认完就开工的，看原视频时复用转好的文字补认
//   ② 商品换物：整条一次生成、不分段（超过 45 秒按镜头切换点切成尽量少的几大段），不再逐段写替换要求；背景照旧默认相近场景
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decideVideoType } from '../src/pipeline/video-type.js';
import { planProductChunks, productSlot, wholeProductPrompt } from '../src/pipeline/product-whole.js';

const T = Date.now();
async function boot(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-d100${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  delete process.env.QC_MAX_RERENDER;
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, services: S } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,settings,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'acc_d', 'd@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), '{}', T);
  const { synthImage } = await import('@lj/media');
  const f = await synthImage(join(mkdtempSync(join(tmpdir(), 'lj-d100img-')), 'p.jpg'), { color: 'red', width: 120, height: 160 });
  await S.putFile('acc/acc_d/assets/p.jpg', f);
  db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', 'ast_j', 'acc_d', 'product', '夹克', 'acc/acc_d/assets/p.jpg', 'image/jpeg', T);
  db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', 'prd_j', 'acc_d', '红色夹克配深色牛仔裤', '', '', JSON.stringify(['ast_j']), T, T);
  return { app, db, S, cookie: { cookie: `lj_session=${auth.createSession('acc_d')}` } };
}

/** 一条存好原视频、停在确认页的作品 */
async function seedReady(db, S, id, { audio = 'none', title = '好看的红色外套', videoType = '', durs = [3, 3] } = {}) {
  const { synthVideo } = await import('@lj/media');
  const vid = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-d100v-')), 'src.mp4'), { scenes: durs.map((dur, i) => ({ dur, color: i % 2 ? 'navy' : 'gray' })), width: 180, height: 320, audio });
  const key = `acc/acc_d/proj/${id}/src.mp4`;
  await S.putFile(key, vid);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id, 'acc_d', id, '服饰鞋包', '自然流', '', 'douyin', 'benchmarks', 0, JSON.stringify(videoType ? { videoType, videoTypeBy: 'user' } : {}), 'ready', T, T);
  db.run("INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)",
    `bm_${id}`, id, 'acc_d', 'douyin', `v_${id}`, JSON.stringify({ id: `v_${id}`, title, saved: { key, at: T } }), 'selected', T);
  db.run('UPDATE projects SET selected_benchmark_id=? WHERE id=?', `bm_${id}`, id);
  S.applyBrief(id, '@[红色夹克配深色牛仔裤](product:prd_j)');
  return { key, vid };
}

// ———————————————— ① 识别规则 ————————————————

test('D100-1 decideVideoType：有人对着镜头说话 → 口播；没人说话换 2 套以上 → 变装；其余 → 商品换物；看图失败按规则', () => {
  const said = { present: true };
  const quiet = { present: false };
  assert.equal(decideVideoType({ model: { type: 'talk', faceOnCamera: true, talkingToCamera: true, reason: '有人讲解' }, speech: said }).key, 'talk');
  // 用户定：有人对着镜头说话就是口播，哪怕也在换衣服
  assert.equal(decideVideoType({ model: { type: 'outfit', talkingToCamera: true, outfitCount: 3 }, speech: said }).key, 'talk');
  // 转写像说话、但人没对着镜头说（旁白）→ 商品换物
  assert.equal(decideVideoType({ model: { type: 'product', faceOnCamera: false, talkingToCamera: false }, speech: said }).key, 'product');
  // 模型说 talk 但转写不像说话（在唱歌）→ 不算口播
  assert.equal(decideVideoType({ model: { type: 'talk', faceOnCamera: true, talkingToCamera: true }, speech: quiet }).key, 'product');
  assert.equal(decideVideoType({ model: { type: 'product', outfitCount: 2 }, speech: quiet }).key, 'outfit', '换了 2 套以上算变装');
  assert.equal(decideVideoType({ model: { type: 'outfit', outfitCount: 4, reason: '换了四套' }, speech: quiet }).reason, '换了四套');
  assert.equal(decideVideoType({ model: { type: 'product' }, speech: quiet }).key, 'product');
  // 看图没成：只按免费规则
  assert.deepEqual(decideVideoType({ model: null, speech: quiet, hint: { likely: true } }).key, 'outfit');
  assert.equal(decideVideoType({ model: null, speech: said }).key, 'talk');
  assert.equal(decideVideoType({ model: null, speech: quiet }).by, 'rule');
  assert.equal(decideVideoType({ model: { type: '乱写' }, speech: quiet }).key, 'product', '不认识的类型按商品换物');
});

// ———————————————— ② 商品换物整条 ————————————————

test('D100-2 planProductChunks：不超过 45 秒整条一段；更长按镜头切换点切成尽量少、每段不超过 45 秒', () => {
  const one = planProductChunks([{ index: 0, start: 0, end: 6 }, { index: 1, start: 6, end: 13.6 }], 13.6);
  assert.equal(one.length, 1);
  assert.deepEqual([one[0].start, one[0].end, one[0].shotIndexes], [0, 13.6, [0, 1]]);
  assert.match(one[0].part, /整条一次生成/);
  // 93.2 秒（珠宝那条）：切 3 段，边界落在镜头切换点上
  const shots = []; let t = 0; let i = 0;
  for (const d of [8, 9, 7.5, 6, 10, 9.7, 8, 7, 9, 10, 8]) { shots.push({ index: i++, start: t, end: t + d }); t += d; }
  const total = Math.round(t * 10) / 10;
  const parts = planProductChunks(shots, total, { maxSec: 45 });
  assert.equal(parts.length, Math.ceil(total / 45));
  assert.ok(parts.every((x) => x.duration <= 45 + 1e-6 && x.duration >= 2), parts.map((x) => x.duration).join(','));
  assert.equal(parts[0].start, 0); assert.equal(parts.at(-1).end, total);
  for (let k = 1; k < parts.length; k++) {
    assert.equal(parts[k].start, parts[k - 1].end, '首尾相接');
    assert.ok(shots.some((s) => Math.abs(s.start - parts[k].start) < 1e-6), `第 ${k + 1} 段从镜头切换点开始`);
  }
  // 单镜头长片：没有切换点就均分
  const flat = planProductChunks([{ index: 0, start: 0, end: 100 }], 100, { maxSec: 45 });
  assert.equal(flat.length, 3);
  assert.ok(flat.every((x) => x.duration <= 45 && x.shotIndexes.includes(0)));
  assert.deepEqual(planProductChunks([], 0), []);
});

test('D100-3 productSlot：只说部位、不描述原片的产品；包臀裙是裙子不是包', () => {
  assert.equal(productSlot('红色夹克配深色牛仔裤').slot, '人物身上穿的那身衣服');
  assert.equal(productSlot('羊绒大衣').slot, '人物身上穿的外套');
  assert.equal(productSlot('黑色包臀裙').slot, '人物身上穿的裙子');
  assert.equal(productSlot('和田玉手镯').slot, '人物手腕上戴的手镯');
  assert.equal(productSlot('小白鞋').slot, '人物脚上穿的鞋子');
  assert.equal(productSlot('真皮托特包').slot, '人物身上的包');
  assert.equal(productSlot('某某', '珠宝玉石').slot, '人物戴的首饰');
  assert.equal(productSlot('粉底液', '美妆个护').slot, '画面里展示的产品');
});

test('D100-4 wholeProductPrompt：@视频1 母版 + 产品图指代；背景默认相近场景；不写「换掉原有的…」', () => {
  const base = { name: '红色夹克配深色牛仔裤', ...productSlot('红色夹克配深色牛仔裤'), productLabels: ['@图片1'] };
  const txt = wholeProductPrompt(base);
  assert.match(txt, /^参考@视频1生成同一条视频。只换产品、背景，其他全部与@视频1逐帧一致：人物的长相、发型、表情/);
  assert.match(txt, /产品：@视频1里人物身上穿的那身衣服，从第一帧到最后一帧都换成@图片1里的那件（红色夹克配深色牛仔裤）；款式、颜色、材质和细节以@图片1为准/);
  assert.match(txt, /背景：换成与@视频1同类型、氛围相近的场景/);
  assert.match(txt, /纯实拍质感/);
  assert.doesNotMatch(txt, /换掉|原有的|不要|不能/, '只写应该怎样，不点名原片的东西、不用否定句');
  // 保持原背景 / 背景图 / 换人
  assert.match(wholeProductPrompt({ ...base, sceneMode: 'keep' }), /背景：与@视频1完全相同。/);
  assert.match(wholeProductPrompt({ ...base, sceneMode: 'keep' }), /^参考@视频1生成同一条视频。只换产品，/);
  assert.match(wholeProductPrompt({ ...base, sceneLabel: '@图片2' }), /背景：换成@图片2中的场景/);
  const withPerson = wholeProductPrompt({ ...base, personLabels: ['@图片1', '@图片2'], productLabels: ['@图片3'] });
  assert.match(withPerson, /只换产品、人物、背景/);
  assert.match(withPerson, /人物：@视频1里的人物换成@图片1、@图片2里的人物/);
  assert.doesNotMatch(withPerson.split('\n')[0], /长相、发型/, '换人时不要求长相和原片一致');
  assert.match(wholeProductPrompt({ ...base, extra: '笑得自然一点' }), /补充要求：笑得自然一点$/);
});

// ———————————————— 平台承担：不扣积分 ————————————————

test('D100-5 free：成本照记、不扣积分、不进客户的积分明细', async () => {
  const { app, db, S } = await boot('free');
  const ctx = { job: { account_id: 'acc_d', project_id: 'prj_f', id: 'job_f' } };
  const before = db.get("SELECT credits FROM accounts WHERE id='acc_d'").credits;
  const r = S.recordCost(ctx, { provider: 'qwen', model: 'v', yuan: 0.5 }, { kind: 'vision', label: '识别视频类型', free: true });
  assert.equal(r.credits, 0);
  assert.equal(db.get("SELECT credits FROM accounts WHERE id='acc_d'").credits, before);
  const row = db.get("SELECT cost_yuan, credits FROM cost_ledger WHERE job_id='job_f'");
  assert.deepEqual([row.cost_yuan, row.credits], [0.5, 0]);
  assert.equal(db.get("SELECT COUNT(*) n FROM credit_ledger WHERE account_id='acc_d' AND delta<0").n, 0, '积分明细里没有扣费');
  // 不带 free 的照常扣
  assert.ok(S.recordCost(ctx, { provider: 'qwen', model: 'v', yuan: 0.5 }, { kind: 'vision' }).credits > 0);
  await app.close();
});

// ———————————————— ① 确认页识别 → 开工 ————————————————

test('D100-6 确认页：原视频存好就排一次识别（幂等、不扣积分）→ 认出类型存在对标上 → 开工没选就用识别的', async () => {
  const { app, db, S, cookie } = await boot('det');
  const { makeContext } = await import('../src/queue/index.js');
  const { detectVideoTypeHandler } = await import('../src/pipeline/video-type.js');
  await seedReady(db, S, 'prj_a', { audio: 'tone', durs: [6, 6, 6] }); // 有声音、够长：mock 转文字的 5 句话语速像说话
  const before = db.get("SELECT credits FROM accounts WHERE id='acc_d'").credits;
  for (let i = 0; i < 2; i++) {
    const r = await app.inject({ method: 'POST', url: '/api/projects/prj_a/benchmarks/bm_prj_a/fetch-source', headers: cookie });
    assert.equal(r.json().saved.status, 'ready');
  }
  const jobs = db.all("SELECT * FROM jobs WHERE project_id='prj_a' AND type='detect_video_type'");
  assert.equal(jobs.length, 1, '同一条对标只排一次');
  let v = (await app.inject({ method: 'GET', url: '/api/projects/prj_a', headers: cookie })).json().project;
  assert.equal(v.videoTypeDetecting, true);
  await detectVideoTypeHandler(S).run(makeContext(app.ctx.queue, app.ctx.queue.get(jobs[0].id)));
  // mock 转文字总能认出几句口播 → 出镜口播
  const auto = JSON.parse(db.get("SELECT item FROM benchmarks WHERE id='bm_prj_a'").item).videoTypeAuto;
  assert.equal(auto.key, 'talk');
  assert.equal(db.get("SELECT credits FROM accounts WHERE id='acc_d'").credits, before, '识别不扣积分');
  assert.ok(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_a' AND credits=0").n >= 1, '成本照记');
  db.run("UPDATE jobs SET status='succeeded' WHERE id=?", jobs[0].id);
  v = (await app.inject({ method: 'GET', url: '/api/projects/prj_a', headers: cookie })).json().project;
  assert.deepEqual(v.benchmarks[0].videoTypeAuto, { key: 'talk', label: '出镜口播', reason: '画面里有人对着镜头讲解' });
  assert.equal(v.videoTypeDetecting, false);
  assert.equal(v.videoType, '', '确认前不替用户写');
  // 认过的不再排
  assert.equal(S.flow.detectVideoType('prj_a', 'bm_prj_a'), null);
  // 开工没带类型 → 用识别的，记成系统选的
  const st = await app.inject({ method: 'POST', url: '/api/projects/prj_a/start', headers: cookie, payload: { brief: '@[红色夹克配深色牛仔裤](product:prd_j)' } });
  assert.equal(st.statusCode, 200, st.body);
  const set = JSON.parse(db.get("SELECT settings FROM projects WHERE id='prj_a'").settings);
  assert.deepEqual([set.videoType, set.videoTypeBy], ['talk', 'auto']);
  await app.close();
});

test('D100-7 开工：用户改选的记成用户选；PUT 改类型记成用户选；存原视频成功后自动排识别', async () => {
  const { app, db, S, cookie } = await boot('start');
  await seedReady(db, S, 'prj_b');
  db.run("UPDATE benchmarks SET item=json_set(item, '$.videoTypeAuto', json(?)) WHERE id='bm_prj_b'", JSON.stringify({ key: 'talk', reason: 'x', by: 'model', at: T }));
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_b/start', headers: cookie, payload: { videoType: 'product' } });
  assert.equal(r.statusCode, 200, r.body);
  const set = JSON.parse(db.get("SELECT settings FROM projects WHERE id='prj_b'").settings);
  assert.deepEqual([set.videoType, set.videoTypeBy], ['product', 'user']);
  await app.inject({ method: 'PUT', url: '/api/projects/prj_b/video-type', headers: cookie, payload: { videoType: 'outfit' } });
  assert.equal(JSON.parse(db.get("SELECT settings FROM projects WHERE id='prj_b'").settings).videoTypeBy, 'user');
  // 存原视频的任务成功后（after 钩子）排识别；不是确认页上选中的那条不排
  await seedReady(db, S, 'prj_c');
  const job = { project_id: 'prj_c', parent_id: null, payload: JSON.stringify({ projectId: 'prj_c', benchmarkId: 'bm_prj_c' }) };
  await S.flow.after('fetch_source', job, { saved: {} });
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_c' AND type='detect_video_type'").n, 1);
  db.run("UPDATE benchmarks SET status='candidate' WHERE id='bm_prj_c'");
  db.run("DELETE FROM jobs WHERE project_id='prj_c'");
  await S.flow.after('prefetch_benchmark', job, { saved: {} });
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_c' AND type='detect_video_type'").n, 0, '没选中的对标不识别');
  await app.close();
});

// ———————————————— ② 看原视频：商品换物不分段 ————————————————

async function runAnalyze(app, pid) {
  const { db, services: S, queue } = app.ctx;
  const { makeContext, YieldSignal } = await import('../src/queue/index.js');
  const { analyzeHandler } = await import('../src/pipeline/analyze.js');
  const job = queue.enqueue({ type: 'analyze_benchmark', accountId: 'acc_d', projectId: pid, payload: { projectId: pid, benchmarkId: `bm_${pid}` } });
  for (let i = 0; i < 20; i++) {
    const err = await analyzeHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (e) => e);
    if (!err) return;
    if (!(err instanceof YieldSignal)) throw err;
  }
  throw new Error('看原视频一直没做完');
}

test('D100-8 看原视频：选了商品换物、原片没人说话 → 整条一段；没选的当场补认（不扣积分）', async () => {
  const { app, db, S } = await boot('an');
  await seedReady(db, S, 'prj_p', { videoType: 'product' });
  await runAnalyze(app, 'prj_p');
  let p = S.project('prj_p');
  assert.equal(p.storyboard.productWhole, true);
  let segs = db.all("SELECT * FROM segments WHERE project_id='prj_p' ORDER BY idx");
  assert.equal(segs.length, 1, '不分段');
  assert.equal(segs[0].start, 0);
  assert.ok(Math.abs(segs[0].end - p.storyboard.source.durationSec) < 0.05);
  assert.match(segs[0].part, /商品换物（整条一次生成）/);
  assert.equal(p.settings.videoTypeBy, 'user', '用户选的不被改');

  // 没选类型、确认页也没认完：看原视频时当场认（没声音 → mock 看图判商品换物）→ 也整条
  await seedReady(db, S, 'prj_q');
  const before = db.get("SELECT credits FROM accounts WHERE id='acc_d'").credits;
  await runAnalyze(app, 'prj_q');
  p = S.project('prj_q');
  assert.deepEqual([p.settings.videoType, p.settings.videoTypeBy], ['product', 'auto']);
  assert.equal(JSON.parse(db.get("SELECT item FROM benchmarks WHERE id='bm_prj_q'").item).videoTypeAuto.key, 'product');
  assert.equal(p.storyboard.productWhole, true);
  assert.equal(db.get("SELECT COUNT(*) n FROM segments WHERE project_id='prj_q'").n, 1);
  assert.ok(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_q' AND label='识别视频类型' AND credits=0").n >= 1, '补认的那次不扣积分');
  assert.ok(before >= db.get("SELECT credits FROM accounts WHERE id='acc_d'").credits);

  // 出镜口播：照旧按内容分段，不打整条标记
  await seedReady(db, S, 'prj_t', { videoType: 'talk' });
  await runAnalyze(app, 'prj_t');
  assert.equal(S.project('prj_t').storyboard.productWhole, undefined);
  await app.close();
});

// ———————————————— ② 生成：整条一次、不写替换要求 ————————————————

test('D100-9 生成：商品换物整条一次提交（固定提示词、产品图、相近背景）→ 自动检查 → 就绪；不再逐段写替换要求', async () => {
  const { app, db, S } = await boot('ren');
  const { vid } = await seedReady(db, S, 'prj_r', { videoType: 'product' });
  const clip = 'acc/acc_d/proj/prj_r/whole.mp4';
  await S.putFile(clip, vid);
  db.run("UPDATE projects SET state='making', storyboard=?, lookbook=? WHERE id='prj_r'",
    JSON.stringify({ source: { durationSec: 6 }, shots: [{ index: 0, start: 0, end: 3 }, { index: 1, start: 3, end: 6 }], texts: [], narration: { present: false }, productWhole: true }), JSON.stringify({ status: 'skipped' }));
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,clip_key,has_face,part,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    'seg_w', 'prj_r', 0, 0, 6, 6, 'pending', '[0,1]', clip, 0, '商品换物（整条一次生成）', T);
  const { makeContext, YieldSignal } = await import('../src/queue/index.js');
  const { renderSegmentHandler, renderHandler } = await import('../src/pipeline/render.js');
  const engine = S.providers.video.primary;
  const subs = [];
  engine.submit = async (x) => { subs.push(x); return { taskId: 'tw' }; };
  engine.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(vid).href });
  S.modelUrl = async (k) => 'mock://' + k;
  const calls = [];
  const llm0 = S.llm;
  S.llm = async (ctx, task, params, opts) => {
    calls.push(task);
    if (task === 'qc') return { productScore: 0.9, faceScore: 0.9, defectScore: 0.9, hardFail: false, issues: [], summary: 'ok' };
    return llm0(ctx, task, params, opts);
  };
  // 分段制作：不再让 AI 逐段写替换要求
  const rj = app.ctx.queue.enqueue({ type: 'render', accountId: 'acc_d', projectId: 'prj_r', payload: { projectId: 'prj_r' } });
  const err = await renderHandler(S).run(makeContext(app.ctx.queue, app.ctx.queue.get(rj.id))).then(() => null, (e) => e);
  assert.ok(!err || err instanceof YieldSignal, err?.message);
  assert.ok(!calls.includes('segmentContract'), '不调「写替换要求」');
  assert.match(JSON.parse(db.get("SELECT contract FROM segments WHERE id='seg_w'").contract).change, /整条一次/);
  // 这一段（整条）生成
  db.run("DELETE FROM jobs WHERE type='render_segment'");
  const job = app.ctx.queue.enqueue({ type: 'render_segment', accountId: 'acc_d', projectId: 'prj_r', payload: { projectId: 'prj_r', segmentId: 'seg_w' } });
  for (let i = 0; i < 5; i++) {
    const e = await renderSegmentHandler(S).run(makeContext(app.ctx.queue, app.ctx.queue.get(job.id))).then(() => null, (x) => x);
    if (!e) break;
    if (!(e instanceof YieldSignal)) throw e;
  }
  assert.equal(subs.length, 1, '整条只提交一次');
  assert.equal(subs[0].durationSec, 6);
  assert.equal(subs[0].images.length, 1, '一张产品图');
  assert.match(subs[0].prompt, /^参考@视频1生成同一条视频。只换产品、背景/);
  assert.match(subs[0].prompt, /人物身上穿的那身衣服，从第一帧到最后一帧都换成@图片1里的那件（红色夹克配深色牛仔裤）/);
  assert.match(subs[0].prompt, /背景：换成与@视频1同类型、氛围相近的场景/, '背景照旧默认相近场景');
  assert.ok(!calls.includes('videoPromptOptimize'), '固定结构直接提交，不交给 skill 改写');
  assert.ok(calls.includes('qc'), '和分段一样自动检查');
  const cand = db.get("SELECT * FROM candidates WHERE segment_id='seg_w'");
  assert.equal(cand.status, 'succeeded');
  assert.equal(JSON.parse(cand.request).productWhole, true);
  assert.equal(db.get("SELECT status FROM segments WHERE id='seg_w'").status, 'preview_ready');
  assert.ok(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_r' AND label='整条视频（商品换物）'").n === 1);
  await app.close();
});
