// 第四轮修正：/revise @声音回归、半截作品、确认页下载竞态（M5）、提示词去文件名/@（N2）、成片页按实际音乐（M10）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function boot(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-r4${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  return app;
}
const T = Date.now();
function seedAccount(db, id, credits = 100000) {
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", id, `${id}@example.com`, '店', 'x', 'merchant', credits, JSON.stringify(['美妆个护']), T);
}
function seedProject(db, id, acc, state, extra = {}) {
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,selected_benchmark_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id, acc, id, '美妆个护', '自然流', extra.brief || '', 'douyin', 'make', 0, JSON.stringify(extra.settings || {}), state, extra.bm || null, T, T);
}

test('REVIEW4-1：/revise @声音 —— 系统声音 / 本人 ready clone 放行，别人的 / 没就绪的 400 且不改', async () => {
  const app = await boot('a');
  const { db, auth } = app.ctx;
  seedAccount(db, 'acc_me'); seedAccount(db, 'acc_other');
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,voice_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", 'prt_me', 'acc_me', 'person', '我', 'active', '[]', 'ready', T, T);
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,voice_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", 'prt_wip', 'acc_me', 'person', '我2', 'active', '[]', 'training', T, T);
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,voice_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", 'prt_other', 'acc_other', 'person', '别人', 'active', '[]', 'ready', T, T);
  seedProject(db, 'prj_r', 'acc_me', 'making');
  db.run('INSERT INTO scripts(id,project_id,version,lines,created_at) VALUES(?,?,?,?,?)', 'scr_r', 'prj_r', 1, JSON.stringify([{ index: 0, text: '这是第一句', start: 0, end: 2 }]), T);
  const cookie = { cookie: `lj_session=${auth.createSession('acc_me')}` };
  const revise = (payload) => app.inject({ method: 'POST', url: '/api/projects/prj_r/revise', headers: cookie, payload });
  const vid = () => JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_r').settings).voiceId;

  let r = await revise({ target: 'voice', text: '@[模拟男声](voice:mock-male)' });
  assert.equal(r.statusCode, 200, `系统声音应放行：${r.body}`);
  assert.equal(vid(), 'mock-male');
  r = await revise({ target: 'voice', text: '@[我](voice:clone:prt_me)' });
  assert.equal(r.statusCode, 200, `本人 ready clone 应放行：${r.body}`);
  assert.equal(vid(), 'clone:prt_me');
  r = await revise({ target: 'voice', text: '@[别人](voice:clone:prt_other)' });
  assert.equal(r.statusCode, 400, '别人的 clone 400');
  assert.equal(vid(), 'clone:prt_me', '不改');
  r = await revise({ target: 'voice', text: '@[我2](voice:clone:prt_wip)' });
  assert.equal(r.statusCode, 400, '没就绪的 clone 400');
  assert.equal(vid(), 'clone:prt_me', '不改');
  r = await revise({ target: 'script', text: '口气活泼一点 @[模拟女声](voice:mock-female)' });
  assert.notEqual(r.statusCode, 400, `target=script 带合法 @声音 不应 400：${r.body}`);
  await app.close();
});

test('REVIEW4-1：新建作品 / 批量做 @别人的声音 → 400，且不留半截作品', async () => {
  const app = await boot('b');
  const { db, auth } = app.ctx;
  seedAccount(db, 'acc_me'); seedAccount(db, 'acc_other');
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,voice_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", 'prt_other', 'acc_other', 'person', '别人', 'active', '[]', 'ready', T, T);
  const cookie = { cookie: `lj_session=${auth.createSession('acc_me')}` };
  const count = () => db.get("SELECT COUNT(*) n FROM projects WHERE account_id='acc_me'").n;
  const n0 = count();
  for (let i = 0; i < 2; i++) {
    const r = await app.inject({ method: 'POST', url: '/api/works', headers: cookie, payload: { brief: '温柔一点 @[别人](voice:clone:prt_other)' } });
    assert.equal(r.statusCode, 400);
  }
  assert.equal(count(), n0, '新建失败不留作品');
  // 合法的照样能建
  const ok = await app.inject({ method: 'POST', url: '/api/works', headers: cookie, payload: { brief: '温柔一点 @[模拟女声](voice:mock-female)' } });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(count(), n0 + 1);

  seedProject(db, 'prj_b', 'acc_me', 'choosing');
  for (const id of ['bm_1', 'bm_2']) db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', id, 'prj_b', 'acc_me', 'douyin', id, '{}', 'candidate', T);
  const n1 = count();
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_b/batch', headers: cookie, payload: { benchmarkIds: ['bm_1', 'bm_2'], brief: '@[别人](voice:clone:prt_other)' } });
  assert.equal(r.statusCode, 400);
  assert.equal(count(), n1, '批量做失败不留作品');
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_b').state, 'choosing', '原作品状态不变');
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_b'").n, 0, '不排任务');
  await app.close();
});

// —— M5：确认页下载（fetch_source）与「就按这个做」（analyze）的竞态 ——
async function m5Setup(tag) {
  const app = await boot(tag);
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { analyzeHandler } = await import('../src/pipeline/analyze.js');
  const { fetchSourceHandler } = await import('../src/pipeline/fetch-source.js');
  seedAccount(db, 'acc_m');
  seedProject(db, 'prj_m', 'acc_m', 'ready', { bm: 'bm_m' });
  db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'bm_m', 'prj_m', 'acc_m', 'douyin', 'v1', JSON.stringify({ id: 'v1', platform: 'douyin', title: '原标题' }), 'selected', T);
  const calls = { download: 0, prep: 0 };
  const hooks = { download: null, prep: null };
  S.bridge.call = async (acc, type, payload) => {
    if (type === 'media.download') { calls.download++; return hooks.download(payload); }
    if (type === 'media.downloadAndPrep') { calls.prep++; return hooks.prep(payload); }
    throw new Error(`unexpected ${type}`);
  };
  const STOP = new Error('STOP_AFTER_PREP');
  S.precheck = () => { throw STOP; }; // prep 之后就停（后面的识别/标注与本用例无关）
  const SERVER_PREP = new Error('SERVER_PREP');
  S.localCopy = async () => { throw SERVER_PREP; }; // 走「已存好的原视频」服务端处理分支的标记
  const item = () => JSON.parse(db.get('SELECT item FROM benchmarks WHERE id=?', 'bm_m').item);
  const runJob = async (h, job) => {
    const ctx = makeContext(queue, queue.get(job.id));
    try { const r = await h.run(ctx); queue.complete(job.id, r ?? null); return { ok: true, r }; }
    catch (e) { return { e }; }
  };
  const manifest = { item: { desc: '分析字段', title: '原标题' }, meta: { duration: 5 }, shots: [], segments: [], sourceKey: 'acc/acc_m/proj/prj_m/bm_v1/source.mp4' };
  return { app, db, S, queue, calls, hooks, item, runJob, STOP, SERVER_PREP, manifest, analyze: analyzeHandler(S), fetch: fetchSourceHandler(S) };
}

test('REVIEW4-2 M5(a)：原视频还在存时点开工 → analyze 等它，不让客户端再下一次', async () => {
  const t = await m5Setup('c');
  const { YieldSignal } = await import('../src/queue/index.js');
  const fj = t.S.flow.fetchSource('prj_m', 'bm_m');
  const aj = t.S.flow.analyze('prj_m', 'bm_m');
  let r = await t.runJob(t.analyze, aj);
  assert.ok(r.e instanceof YieldSignal, `fetch_source 在跑时 analyze 应让出等待：${r.e?.message}`);
  assert.equal(t.calls.prep, 0, '没让客户端再下载');
  t.hooks.download = async () => ({ key: 'acc/acc_m/proj/prj_m/bm_v1/source.mp4', coverKey: null, item: { title: '原标题', author: '作者' } });
  r = await t.runJob(t.fetch, fj);
  assert.ok(r.ok, r.e?.message);
  r = await t.runJob(t.analyze, aj);
  assert.equal(r.e, t.SERVER_PREP, '存好后走服务端处理已存的原视频');
  assert.equal(t.calls.prep, 0, '客户端 downloadAndPrep 调用 0 次');
  assert.equal(t.item().saved.key, 'acc/acc_m/proj/prj_m/bm_v1/source.mp4');
  assert.equal(t.item().author, '作者');
  await t.app.close();
});

test('REVIEW4-2 M5(b)：两边并发写对标，谁先谁后都不互相覆盖', async () => {
  // 顺序 1：analyze 走客户端下载期间，fetch_source 存好了 → analyze 写回不丢 saved
  let t = await m5Setup('d');
  const aj = t.S.flow.analyze('prj_m', 'bm_m');
  t.hooks.download = async () => ({ key: 'acc/acc_m/proj/prj_m/bm_v1/source.mp4', coverKey: 'acc/acc_m/proj/prj_m/bm_v1/cover.jpg', item: { author: '作者' } });
  t.hooks.prep = async () => {
    const fj = t.S.flow.fetchSource('prj_m', 'bm_m');
    const r = await t.runJob(t.fetch, fj);
    assert.ok(r.ok, r.e?.message);
    return t.manifest;
  };
  let r = await t.runJob(t.analyze, aj);
  assert.equal(r.e, t.STOP, r.e?.message);
  assert.equal(t.item().saved?.key, 'acc/acc_m/proj/prj_m/bm_v1/source.mp4', 'saved.key 还在');
  assert.equal(t.item().desc, '分析字段', '分析字段也在');
  assert.equal(t.item().author, '作者');
  await t.app.close();

  // 顺序 2：fetch_source 下载期间，analyze 先写了分析字段 → fetch 写回不丢分析字段
  t = await m5Setup('e');
  const fj = t.S.flow.fetchSource('prj_m', 'bm_m');
  t.hooks.download = async () => {
    // 模拟另一路先把分析字段写进去
    const { patchBenchmarkItem } = await import('../src/pipeline/fetch-source.js');
    patchBenchmarkItem(t.S, 'bm_m', (cur) => ({ ...cur, desc: '分析字段' }));
    return { key: 'acc/acc_m/proj/prj_m/bm_v1/source2.mp4', coverKey: null, item: { author: '作者' } };
  };
  r = await t.runJob(t.fetch, fj);
  assert.ok(r.ok, r.e?.message);
  assert.equal(t.item().saved?.key, 'acc/acc_m/proj/prj_m/bm_v1/source2.mp4');
  assert.equal(t.item().desc, '分析字段', 'fetch 写回没把分析字段冲掉');
  await t.app.close();
});

test('REVIEW4-2 M5(c)：确认页下载失败 → analyze 回退客户端下载并成功', async () => {
  const t = await m5Setup('f');
  const fj = t.S.flow.fetchSource('prj_m', 'bm_m');
  t.hooks.download = async () => { throw Object.assign(new Error('下载失败'), { code: 'PROVIDER_ERROR' }); };
  let r = await t.runJob(t.fetch, fj);
  assert.ok(r.e, '下载失败');
  t.queue.fail(fj.id, r.e); // 交给队列（可能会重排一次）
  assert.equal(t.item().saved?.failed, true);
  t.hooks.prep = async () => t.manifest;
  const aj = t.S.flow.analyze('prj_m', 'bm_m');
  r = await t.runJob(t.analyze, aj);
  assert.equal(r.e, t.STOP, `应回退客户端下载并走完 prep：${r.e?.message}`);
  assert.equal(t.calls.prep, 1, '客户端下载 1 次');
  assert.equal(t.queue.getStep(aj.id, 'prep')?.status, 'done');
  assert.equal(t.item().desc, '分析字段');
  await t.app.close();
});

// —— N2：给模型的补充需求不带文件名 / @ 标记 ——
test('REVIEW4-3 N2：各提示词里不出现文件名和 @；产品名 / 人物名保留', async () => {
  const app = await boot('g');
  const { db, services: S, auth } = app.ctx;
  const { PROMPTS } = await import('../src/prompts/index.js');
  seedAccount(db, 'acc_n');
  const raw = '温柔一点 @[IMG_2034.jpg](scene:ast_1) 戴上 @[手镯](product:pd_1) 让 @[小雅](person:prt_1) 来讲 @[清脆女声](voice:mock-female) @[WechatIMG12](product:pd_2) @[20231101](person:prt_2) @[DSC0001](scene:ast_2) @[口播一](script:scr_1)';
  seedProject(db, 'prj_n', 'acc_n', 'making', { brief: raw });
  const brief = S.project('prj_n').brief;
  const seg = [{ index: 0, start: 0, end: 5, duration: 5, shots: [] }];
  const built = [
    PROMPTS.keywords.build({ industry: '珠宝玉石', goal: '自然流', brief }),
    PROMPTS.findLoop.build({ industry: '珠宝玉石', goal: '自然流', brief, keywords: ['手镯'] }),
    PROMPTS.reviewFirst.build({ industry: '珠宝玉石', goal: '自然流', brief, candidates: [] }),
    PROMPTS.reviewFinal.build({ industry: '珠宝玉石', goal: '自然流', brief, candidates: [] }),
    PROMPTS.findFeedback.build({ industry: '珠宝玉石', goal: '自然流', brief, picks: [] }),
    PROMPTS.segmentContract.build({ productName: '手镯', segments: seg, hasPerson: true, personText: '小雅', brief }),
    PROMPTS.script.build({ industry: '珠宝玉石', goal: '自然流', brief, productName: '手镯', sentences: [{ start: 0, end: 2, text: '你好' }], analysis: {} }),
    PROMPTS.textContract.build({ goal: '自然流', brief, productName: '手镯', texts: [] }),
    PROMPTS.lookbook.build({ productName: '手镯', hasPerson: true, hasProduct: true, instruction: brief }),
  ].map((x) => [x.system, x.user, x.prompt].filter(Boolean).join('\n'));
  for (const s of built) {
    for (const bad of ['IMG_2034', '.jpg', 'WechatIMG', '20231101', 'DSC0001', '清脆女声', '口播一', '](']) assert.ok(!s.includes(bad), `提示词里不该出现「${bad}」`);
    // 提示词模板自身可能有 @ 之外的说明，这里只检查补充需求那段：不含 @
  }
  assert.ok(!brief.includes('@'), `给模型的 brief 不含 @：${brief}`);
  assert.match(brief, /手镯/); assert.match(brief, /小雅/); assert.match(brief, /温柔一点/);
  assert.ok(built.some((s) => s.includes('手镯') && s.includes('小雅')), '提示词里保留产品名和人物名');
  // 说一句（针对文案）给模型的那句话同样不带 @ / 文件名
  db.run('INSERT INTO scripts(id,project_id,version,lines,created_at) VALUES(?,?,?,?,?)', 'scr_n', 'prj_n', 1, JSON.stringify([{ index: 0, text: '第一句', start: 0, end: 2 }]), T);
  const seen = [];
  S.llm = async (_ctx, name, params) => { seen.push([name, params]); return { lines: [] }; };
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_n/revise', headers: { cookie: `lj_session=${auth.createSession('acc_n')}` }, payload: { target: 'script', text: '提一下 @[手镯](product:pd_1) 别说 @[IMG_9.png](scene:ast_9)' } });
  assert.equal(r.statusCode, 200, r.body);
  const ins = seen.find((x) => x[0] === 'scriptRevise')[1].instruction;
  assert.ok(!ins.includes('@') && !ins.includes('IMG_9'), `scriptRevise 指令：${ins}`);
  assert.match(ins, /手镯/);
  await app.close();
});

// —— M10：成片页按实际用的音乐说话 ——
test('REVIEW4-4 M10：合成把实际用的音乐记进 renders.options.bgmUsed，作品接口透出，成片页按实际显示', async () => {
  const app = await boot('h');
  const { db, services: S, queue, auth } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { composeHandler } = await import('../src/pipeline/compose.js');
  seedAccount(db, 'acc_c');
  const sb = (bgmKey) => JSON.stringify({ source: { storageKey: 'k/source.mp4', bgmKey, width: 1080, height: 1920 }, shots: [] });
  const t = Date.now();
  const run = async (pid, storyboard, settings) => {
    db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,storyboard,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)", pid, 'acc_c', pid, '美妆个护', '自然流', '', 'douyin', 'make', 0, JSON.stringify(settings), storyboard, 'finalizing', t, t);
    db.run('INSERT INTO candidates(id,segment_id,project_id,status,video_key,created_at) VALUES(?,?,?,?,?,?)', `cand_${pid}`, `seg_${pid}`, pid, 'succeeded', 'k/clip.mp4', t);
    db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,chosen_candidate_id,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", `seg_${pid}`, pid, 0, 0, 5, 5, 'preview_ready', '[]', '{}', `cand_${pid}`, t);
    const job = queue.enqueue({ type: 'compose', accountId: 'acc_c', projectId: pid, payload: { projectId: pid } });
    const STOP = new Error('STOP');
    S.localCopy = async () => { throw STOP; }; // 只看记下来的 bgmUsed，不真合成
    try { await composeHandler(S).run(makeContext(queue, queue.get(job.id))); } catch (e) { assert.equal(e, STOP, e.message); }
    return JSON.parse(db.get('SELECT options FROM renders WHERE project_id=?', pid).options).bgmUsed;
  };
  assert.equal(await run('prj_amb', sb('k/source.mp4'), { bgm: { mode: 'original' } }), 'ambient', '分轨没过检查：实际是节奏相近的');
  assert.equal(await run('prj_org', sb('k/bgm.m4a'), { bgm: { mode: 'original' } }), 'original');
  assert.equal(await run('prj_none', sb('k/bgm.m4a'), { bgm: { mode: 'none' } }), 'none');

  // 接口透出
  db.run("UPDATE renders SET status='succeeded', video_key='k/v.mp4' WHERE project_id='prj_amb'");
  db.run("UPDATE projects SET state='done' WHERE id='prj_amb'");
  const r = await app.inject({ method: 'GET', url: '/api/projects/prj_amb', headers: { cookie: `lj_session=${auth.createSession('acc_c')}` } });
  assert.equal(r.statusCode, 200, r.body);
  const body = JSON.parse(r.body);
  assert.equal((body.project || body).renders[0].bgmUsed, 'ambient');

  // 成片页文案
  const { bgmUsedLabel } = await import('../../web/src/lib/bgm.js');
  assert.ok(!bgmUsedLabel('ambient').includes('沿用原片'), bgmUsedLabel('ambient'));
  assert.equal(bgmUsedLabel('ambient'), '节奏相近的音乐');
  assert.equal(bgmUsedLabel('original'), '沿用原片音乐');
  assert.equal(bgmUsedLabel('none'), '这一版没有音乐');
  assert.equal(bgmUsedLabel('upload'), '你上传的音乐');
  assert.ok(!bgmUsedLabel(undefined).includes('沿用原片'), '老成片不知道实际用了什么，不说「沿用原片」');
  const { readFileSync } = await import('node:fs');
  const done = readFileSync(new URL('../../web/src/pages/work/Done.jsx', import.meta.url), 'utf8');
  assert.ok(!done.includes('沿用原片音乐'), '成片页角标不再写死「沿用原片音乐」');
  assert.ok(!/\['音乐',[^\]]*沿用原片那首/.test(done), '成片页信息行不再写死「沿用原片那首」');
  await app.close();
});

// ================= 第四轮整体审查：直接修的问题 =================

test('AUDIT 计费-1：配音中途停下（余额不足/出错），续做时已配好的句子不重配、不重扣', async () => {
  const app = await boot('v');
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { voiceHandler } = await import('../src/pipeline/compose.js');
  seedAccount(db, 'acc_t');
  seedProject(db, 'prj_t', 'acc_t', 'making');
  const lines = ['第一句话', '第二句话', '第三句话', '第四句话'].map((text, i) => ({ index: i, text, start: i * 2, end: i * 2 + 2 }));
  db.run('INSERT INTO scripts(id,project_id,version,lines,created_at) VALUES(?,?,?,?,?)', 'scr_t', 'prj_t', 1, JSON.stringify(lines), T);
  const tts = S.providers.tts;
  const orig = tts.synthesize.bind(tts);
  let calls = 0, failAt = 3;
  tts.synthesize = async (x) => { calls++; if (calls === failAt) throw Object.assign(new Error('模拟出错'), { code: 'PROVIDER_ERROR' }); return orig(x); };
  const job = queue.enqueue({ type: 'voice', accountId: 'acc_t', projectId: 'prj_t', payload: { projectId: 'prj_t', quiet: true } });
  const charges = () => db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_t' AND kind='tts'").n;
  await assert.rejects(voiceHandler(S).run(makeContext(queue, queue.get(job.id))), /模拟出错/);
  assert.equal(charges(), 2, '前两句已扣');
  calls = 0; failAt = -1;
  await voiceHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.equal(calls, 2, '续做只配剩下两句');
  assert.equal(charges(), 4, '每句只扣一次');
  await app.close();
});

test('AUDIT 计费-2：同一张图连点「认一下」/ 充值后补认，只排一个识别任务', async () => {
  const app = await boot('w');
  const { db, auth, billing, queue } = app.ctx;
  seedAccount(db, 'acc_s');
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_sc', 'acc_s', 'scene', '卧室', 'acc/acc_s/x.jpg', 'image/jpeg', '{}', T);
  const cookie = { cookie: `lj_session=${auth.createSession('acc_s')}` };
  const n = () => db.get("SELECT COUNT(*) n FROM jobs WHERE type='recognize_asset' AND status IN ('queued','running','waiting')").n;
  for (let i = 0; i < 3; i++) assert.equal((await app.inject({ method: 'POST', url: '/api/scenes/ast_sc/recognize', headers: cookie })).statusCode, 200);
  assert.equal(n(), 1, '连点只排一个');
  // 这个任务因余额不足停在 waiting/credits，素材上记了 INSUFFICIENT_CREDITS → 充值
  const jid = db.get("SELECT id FROM jobs WHERE type='recognize_asset'").id;
  db.run("UPDATE jobs SET status='waiting', wait_reason='credits' WHERE id=?", jid);
  db.run("UPDATE assets SET meta=? WHERE id='ast_sc'", JSON.stringify({ recognizing: false, recognizeError: 'INSUFFICIENT_CREDITS' }));
  billing.grant('acc_s', 1000, '充值');
  await new Promise((r) => setImmediate(r)); // onGrant 在 setImmediate 里跑
  assert.equal(n(), 1, '充值后只继续原来那个，不再另排一个');
  assert.equal(queue.get(jid).status, 'queued');
  await app.close();
});

test('AUDIT 计费-3：积分页按作品展开的明细不受「最近 300 笔」限制', async () => {
  const app = await boot('x');
  const { db, auth } = app.ctx;
  seedAccount(db, 'acc_l');
  seedProject(db, 'prj_old', 'acc_l', 'done');
  seedProject(db, 'prj_new', 'acc_l', 'making');
  db.run("INSERT INTO credit_ledger(id,account_id,delta,balance,reason,ref,created_at,project_id,kind) VALUES(?,?,?,?,?,?,?,?,?)", 'cl_old', 'acc_l', -50, 0, '老作品看原视频', null, T - 86400e3, 'prj_old', 'charge');
  db.run("INSERT INTO cost_ledger(id,account_id,project_id,cost_yuan,credits,created_at) VALUES(?,?,?,?,?,?)", 'co_old', 'acc_l', 'prj_old', 0.25, 50, T - 86400e3);
  for (let i = 0; i < 320; i++) db.run("INSERT INTO credit_ledger(id,account_id,delta,balance,reason,ref,created_at,project_id,kind) VALUES(?,?,?,?,?,?,?,?,?)", `cl_${i}`, 'acc_l', -1, 0, '配音', null, T + i, 'prj_new', 'charge');
  const r = await app.inject({ method: 'GET', url: '/api/me/credits', headers: { cookie: `lj_session=${auth.createSession('acc_l')}` } });
  const g = JSON.parse(r.body).groups.find((x) => x.id === 'prj_old');
  assert.ok(g, '老作品在分组里');
  assert.ok(Array.isArray(g.items) && g.items.some((x) => x.id === 'cl_old'), '老作品展开能看到它的扣费明细');
  const src = (await import('node:fs')).readFileSync(new URL('../../web/src/pages/Credits.jsx', import.meta.url), 'utf8');
  assert.match(src, /\.items/, '前端按分组自带的明细展开');
  await app.close();
});

test('AUDIT 越权-1：新建作品时带别人的素材 id，不落库、不透出', async () => {
  const app = await boot('y');
  const { db, auth } = app.ctx;
  seedAccount(db, 'acc_a'); seedAccount(db, 'acc_b');
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_b', 'acc_b', 'product', 'B 的图', 'acc/acc_b/p.jpg', 'image/jpeg', '{}', T);
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_a', 'acc_a', 'product', 'A 的图', 'acc/acc_a/p.jpg', 'image/jpeg', '{}', T);
  const cookie = { cookie: `lj_session=${auth.createSession('acc_a')}` };
  const r = await app.inject({ method: 'POST', url: '/api/projects', headers: cookie, payload: { industry: '美妆个护', goal: '自然流', startKeywords: false, product: { name: 'x', assetIds: ['ast_b', 'ast_a'] } } });
  assert.equal(r.statusCode, 200, r.body);
  const pj = JSON.parse(r.body).project;
  assert.deepEqual(JSON.parse(db.get('SELECT product FROM projects WHERE id=?', pj.id).product).assetIds, ['ast_a']);
  assert.ok(!JSON.stringify(pj).includes('acc_b'), '不透出别人的素材');
  // 老数据里已经混进别人的 id：作品页也不透出
  db.run('UPDATE projects SET product=? WHERE id=?', JSON.stringify({ name: 'x', assetIds: ['ast_b'] }), pj.id);
  const g = await app.inject({ method: 'GET', url: `/api/projects/${pj.id}`, headers: cookie });
  assert.ok(!g.body.includes('acc_b'), '作品页不透出别人的素材');
  await app.close();
});

test('AUDIT 越权-2：客户端命令只能由本账号回报结果 / 进度', async () => {
  const app = await boot('z');
  const { db, auth, bridge } = app.ctx;
  seedAccount(db, 'acc_a'); seedAccount(db, 'acc_b');
  const cid = bridge.send('acc_b', 'media.download', {});
  const cookieA = { cookie: `lj_session=${auth.createSession('acc_a')}` };
  await app.inject({ method: 'POST', url: `/api/agent/commands/${cid}/result`, headers: cookieA, payload: { ok: true, data: { key: 'acc/acc_a/x.mp4' } } });
  await app.inject({ method: 'POST', url: `/api/agent/commands/${cid}/progress`, headers: cookieA, payload: { text: 'x' } });
  const c = bridge.get(cid);
  assert.equal(c.status, 'pending', '别的账号回报不生效');
  assert.equal(c.progress, null);
  const agB = bridge.register('acc_b', { deviceId: 'dev_b' });
  db.run('UPDATE agents SET last_seen=0 WHERE id=?', agB.id);
  await app.inject({ method: 'POST', url: '/api/agent/heartbeat', headers: cookieA, payload: { agentId: agB.id } });
  assert.equal(db.get('SELECT last_seen FROM agents WHERE id=?', agB.id).last_seen, 0, '不能替别人的电脑报在线');
  await app.close();
});

test('AUDIT 越权-3：客户端回来的存储路径必须在本作品下（不能指到别人的文件）', async () => {
  const t = await m5Setup('k');
  // 确认页存原视频：回了别人的 key
  const fj = t.S.flow.fetchSource('prj_m', 'bm_m');
  t.hooks.download = async () => ({ key: 'acc/acc_other/proj/p/exports/v1/成片.mp4', coverKey: null, item: { sourceKey: 'acc/acc_other/x.mp4', saved: { key: 'acc/acc_other/y.mp4' } } });
  let r = await t.runJob(t.fetch, fj);
  assert.ok(r.e, '拒收');
  assert.ok(!t.item().saved?.key, '不记');
  assert.equal(t.item().sourceKey, undefined, 'item 里带来的 sourceKey 不收');
  // 开工下载：manifest 里有别人的 key
  t.queue.fail(fj.id, r.e); t.queue.cancel(fj.id);
  t.hooks.prep = async () => ({ ...t.manifest, sourceKey: 'acc/acc_other/proj/p/source.mp4' });
  const aj = t.S.flow.analyze('prj_m', 'bm_m');
  r = await t.runJob(t.analyze, aj);
  assert.notEqual(r.e, t.STOP, '不该走到后面');
  assert.match(String(r.e?.message), /路径/);
  await t.app.close();
});

test('AUDIT 计费-4：对口型扣过费后后面一步出错重试，不再对一次、不再扣一次', async () => {
  const app = await boot('lp');
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { postprocessCandidate } = await import('../src/pipeline/render.js');
  const { synthSpeech } = await import('@lj/media');
  const { copyFileSync } = await import('node:fs');
  seedAccount(db, 'acc_lp');
  seedProject(db, 'prj_lp', 'acc_lp', 'making');
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 4 } }), 'prj_lp');
  db.run('INSERT INTO scripts(id,project_id,version,lines,voice,created_at) VALUES(?,?,?,?,?,?)', 'scr_lp', 'prj_lp', 1, JSON.stringify([{ index: 0, text: '你好', start: 0, end: 3 }]),
    JSON.stringify({ voiceId: 'mock-female', speed: 1, lines: [{ index: 0, hash: 'h1', key: 'acc/acc_lp/proj/prj_lp/voice/l0_h1.wav', start: 0, duration: 2 }] }), T);
  const wav = join(mkdtempSync(join(tmpdir(), 'lj-lpw-')), 'v.wav');
  await synthSpeech(wav, { text: '你好你好你好你好', charsPerSec: 4 });
  // 配音轨：存储里「已有」，下载时给一段真音频
  const lipKeys = new Set();
  S.storage.exists = async (k) => k.includes('/voice/track_') || lipKeys.has(k);
  S.storage.download = async (_k, local) => { copyFileSync(wav, local); };
  const realPut = S.putFile.bind(S);
  S.putFile = async (k, f) => { if (/_lip_/.test(k)) lipKeys.add(k); try { await realPut(k, f); } catch (_) {} };
  let syncs = 0;
  S.providers.lipsync = { enabled: true, pricePerSec: 0.01, async sync() { syncs++; return { videoUrl: 'data:video/mp4;base64,AAAA', cost: { provider: 'mock', model: 'lip', yuan: 0.05 } }; } };
  S.modelUrl = async (k) => `mock://${k}`;
  const STOP = new Error('STOP');
  S.localCopy = async () => { throw STOP; }; // 对完口型后的下一步出错
  const p = S.project('prj_lp');
  const seg = { id: 'seg_lp', idx: 0, start: 0, duration: 3, end: 3, has_face: 1 };
  const cand = { id: 'cand_lp', video_key: 'acc/acc_lp/proj/prj_lp/seg0_r0.mp4' };
  const job = queue.enqueue({ type: 'segment_post', accountId: 'acc_lp', projectId: 'prj_lp', payload: {} });
  for (let i = 0; i < 2; i++) {
    const dir = mkdtempSync(join(tmpdir(), 'lj-lpd-'));
    await assert.rejects(postprocessCandidate(S, makeContext(queue, queue.get(job.id)), p, seg, cand, dir), (e) => e === STOP || (console.error(e), false));
  }
  assert.equal(syncs, 1, '重试不再对口型');
  assert.equal(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_lp' AND kind='lipsync'").n, 1, '只扣一笔');
  await app.close();
});

test('AUDIT 跑不通-1：批量做的每条作品建好就记下选中的对标（make 先跑也不会「还没选要做的视频」）', async () => {
  const app = await boot('bt');
  const { db, auth } = app.ctx;
  seedAccount(db, 'acc_bt');
  seedProject(db, 'prj_bt', 'acc_bt', 'choosing');
  for (const id of ['bm_x1', 'bm_x2', 'bm_x3']) db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', id, 'prj_bt', 'acc_bt', 'douyin', id, JSON.stringify({ id }), 'candidate', T);
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_bt/batch', headers: { cookie: `lj_session=${auth.createSession('acc_bt')}` }, payload: { benchmarkIds: ['bm_x1', 'bm_x2', 'bm_x3'] } });
  assert.equal(r.statusCode, 200, r.body);
  for (const pid of JSON.parse(r.body).projects) {
    const p = db.get('SELECT selected_benchmark_id s FROM projects WHERE id=?', pid);
    assert.ok(p.s, `${pid} 记下了选中的对标`);
    assert.equal(db.get('SELECT status FROM benchmarks WHERE id=?', p.s).status, 'selected');
  }
  await app.close();
});

test('AUDIT 跑不通-2：看原视频失败后，作品页能看到原因，点「重试」会重新看原视频', async () => {
  const app = await boot('rs');
  const { db, auth, queue } = app.ctx;
  seedAccount(db, 'acc_rs');
  seedProject(db, 'prj_rs', 'acc_rs', 'making', { bm: 'bm_rs' });
  db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'bm_rs', 'prj_rs', 'acc_rs', 'douyin', 'v', '{"id":"v"}', 'selected', T);
  const aj = queue.enqueue({ type: 'analyze_benchmark', accountId: 'acc_rs', projectId: 'prj_rs', payload: { projectId: 'prj_rs', benchmarkId: 'bm_rs' }, maxAttempts: 1 });
  queue.fail(aj.id, Object.assign(new Error('你的电脑没在线，原视频没下载下来'), { code: 'AGENT_OFFLINE' }));
  const mj = queue.enqueue({ type: 'make', accountId: 'acc_rs', projectId: 'prj_rs', payload: { projectId: 'prj_rs' }, maxAttempts: 1 });
  queue.fail(mj.id, Object.assign(new Error('你的电脑没在线，原视频没下载下来'), { code: 'AGENT_OFFLINE' }));
  const cookie = { cookie: `lj_session=${auth.createSession('acc_rs')}` };
  const v = JSON.parse((await app.inject({ method: 'GET', url: '/api/projects/prj_rs', headers: cookie })).body).project;
  assert.ok(v.failed && v.failed.error, '作品页能看到没做下去的原因');
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_rs/resume', headers: cookie });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_rs' AND type='analyze_benchmark' AND status='queued'").n, 1, '重新排了看原视频');
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_rs' AND type='make' AND status='queued'").n, 1, '重新排了 make');
  const v2 = JSON.parse((await app.inject({ method: 'GET', url: '/api/projects/prj_rs', headers: cookie })).body).project;
  assert.ok(!v2.failed, '重试后不再显示失败');
  await app.close();
});

test('AUDIT 跑不通-3：PUT /product 不再 500；识别时 @ 了它的作品已删也不冲掉识别结果', async () => {
  const app = await boot('pp');
  const { db, auth, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { recognizeHandler } = await import('../src/pipeline/recognize.js');
  seedAccount(db, 'acc_pp');
  seedProject(db, 'prj_pp', 'acc_pp', 'ready');
  const cookie = { cookie: `lj_session=${auth.createSession('acc_pp')}` };
  const r = await app.inject({ method: 'PUT', url: '/api/projects/prj_pp/product', headers: cookie, payload: { name: '手镯', assetIds: [] } });
  assert.equal(r.statusCode, 200, r.body);
  // 识别：引用这张图的作品已删
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_pp', 'acc_pp', 'scene', '卧室', 'acc/acc_pp/x.jpg', 'image/jpeg', '{}', T);
  seedProject(db, 'prj_del', 'acc_pp', 'making');
  db.run('UPDATE projects SET mentions=?, deleted_at=? WHERE id=?', JSON.stringify({ scenes: [{ id: 'ast_pp', name: '卧室' }] }), T, 'prj_del');
  const { synthImage } = await import('@lj/media');
  const img = join(mkdtempSync(join(tmpdir(), 'lj-ppi-')), 's.jpg');
  await synthImage(img, { width: 64, height: 64 });
  S.localCopy = async () => img;
  const job = queue.enqueue({ type: 'recognize_asset', accountId: 'acc_pp', payload: { assetId: 'ast_pp', kind: 'scene' } });
  await recognizeHandler(S).run(makeContext(queue, queue.get(job.id)));
  const m = JSON.parse(db.get("SELECT meta FROM assets WHERE id='ast_pp'").meta);
  assert.ok(m.desc, `识别结果还在：${JSON.stringify(m)}`);
  assert.ok(!m.recognizeError, '不记失败');
  await app.close();
});

test('AUDIT 客户看到-1：上游报错不把厂商名 / 状态码原样给客户；@场景缩略图有图', async () => {
  const app = await boot('er');
  const { db, auth, services: S } = app.ctx;
  const { AppError } = await import('@lj/shared');
  seedAccount(db, 'acc_er');
  seedProject(db, 'prj_er', 'acc_er', 'making');
  db.run('INSERT INTO scripts(id,project_id,version,lines,created_at) VALUES(?,?,?,?,?)', 'scr_er', 'prj_er', 1, JSON.stringify([{ index: 0, text: '一句', start: 0, end: 2 }]), T);
  S.llm = async () => { throw new AppError('PROVIDER_ERROR', '通义千问返回错误（429）：Requests rate limit exceeded'); };
  const cookie = { cookie: `lj_session=${auth.createSession('acc_er')}` };
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_er/revise', headers: cookie, payload: { target: 'script', text: '活泼一点' } });
  const msg = JSON.parse(r.body).error.message;
  assert.ok(!/通义|千问|429|rate limit/i.test(msg), `给客户的报错：${msg}`);
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_er', 'acc_er', 'scene', '卧室', 'acc/acc_er/s.jpg', 'image/jpeg', '{}', T);
  const m = JSON.parse((await app.inject({ method: 'GET', url: '/api/mentions', headers: cookie })).body);
  assert.ok(m.scenes.find((x) => x.id === 'ast_er').thumb, '@场景 有缩略图');
  await app.close();
});

test('AUDIT 跑不通-4：提交生成时网络超时，这一版保持排队、重试时重新提交（不白白用掉一轮自动重做）', async () => {
  const app = await boot('sub');
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  seedAccount(db, 'acc_sub');
  seedProject(db, 'prj_sub', 'acc_sub', 'making');
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 5 }, shots: [], texts: [] }), 'prj_sub');
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'seg_sub', 'prj_sub', 0, 0, 5, 5, 'pending', '[]', '{}', 'acc/acc_sub/proj/prj_sub/seg0.mp4', T);
  S.modelUrl = async (k) => `mock://${k}`;
  const engine = S.providers.video.primary;
  let submits = 0;
  const STOP = Object.assign(new Error('STOP'), { retryable: true });
  engine.submit = async () => { submits++; if (submits === 1) throw Object.assign(new Error('请求超时'), { code: 'TIMEOUT' }); throw STOP; };
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_sub', projectId: 'prj_sub', payload: { projectId: 'prj_sub', segmentId: 'seg_sub', candidates: 1 } });
  await assert.rejects(renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id))), /请求超时/);
  const c0 = db.get("SELECT round, status FROM candidates WHERE segment_id='seg_sub'");
  assert.equal(c0.status, 'queued', '超时后这一版仍在排队');
  await assert.rejects(renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id))), (e) => e === STOP);
  assert.equal(submits, 2, '重试时重新提交');
  assert.equal(db.get("SELECT COUNT(*) n FROM candidates WHERE segment_id='seg_sub' AND round>?", c0.round).n, 0, '没有进下一轮自动重做');
  await app.close();
});

test('AUDIT 客户看到-2：前端不再写死不真实的状态 / 说法', async () => {
  const { readFileSync } = await import('node:fs');
  const rd = (f) => readFileSync(new URL(`../../web/src/${f}`, import.meta.url), 'utf8');
  const making = rd('pages/work/Making.jsx');
  assert.ok(!/\{segs\.length && cur/.test(making), '分段标题旁不会冒出 0');
  assert.ok(!/done: !!r\b/.test(making) && !/done: !!r\?\.videoUrl/.test(making), '合成清单不拿上一版成片充当「好了」');
  assert.match(making, /p\.failed && !finalizing/, '没做下去时有原因和重试');
  assert.ok(!/成片沿用原片的节奏和音乐/.test(making), '制作页不保证一定沿用原片音乐');
  const done = rd('pages/work/Done.jsx');
  assert.ok(!/换成你 @ 的人|雅\|主播\|声音/.test(done), '成片页「主播」按真实人物说');
  const works = rd('pages/Works.jsx');
  assert.ok(!/!w\.paused/.test(works), '我的作品：暂停中的不会同时出现「暂停」和「继续」');
  const caps = rd('components/TaskCaps.jsx');
  assert.match(caps, /cur\.kind === 'run' && cur\.state === 'making'/, '合成中不给「暂停这一条」');
});
