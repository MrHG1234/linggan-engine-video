// D103（2026-12-25 用户定）：看原视频提速
//   1) 「再做一条」直接用上一条看过的原片和结果，不重新下载、不重新看、不重复扣费；有一样对不上就照常从头看
//   2) 卡点变装：看穿搭和逐镜头看图同时跑；拆解和切片段同时跑；风格锚不挡后面
//   3) 定妆照同时出 6 张、配音同时配几句，结果和顺序不变
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickReusable, READ_VERSION } from '../src/pipeline/reuse.js';
import { mapLimit, allDone } from '../src/pipeline/parallel.js';
import { canLookEarly } from '../src/pipeline/analyze.js';

const T = 1798160000000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const skip = !process.env.FFMPEG_PATH;

test('REUSE-1 挑哪些能直接用：没看清的镜头、没做成的分轨、类型不同的穿搭都不用', () => {
  const ok = { read_meta: { v: READ_VERSION, type: 'outfit', useLen: 8 }, prep: { sourceKey: 'a/s.mp4', shots: [{ index: 0 }, { index: 1 }] }, asr: [], asr_cal: [], bgm: { key: 'a_bgm.m4a' }, 'vision:0': { action: 'x' }, 'vision:1': { action: 'y' }, textBoxes: {}, textTiming: {}, style: { look: {} }, looks: { detected: true }, looks_snap: { detected: true }, analysis: { hook: 1 }, semantic: [1], looks_have: { have: 6 } };
  const keys = (s, o) => Object.keys(pickReusable(s, o) || {}).sort();
  assert.deepEqual(keys(ok, { type: 'outfit' }), ['asr', 'asr_cal', 'bgm', 'looks', 'looks_snap', 'prep', 'style', 'textBoxes', 'textTiming', 'vision:0', 'vision:1']);
  assert.ok(!keys(ok, { type: 'outfit' }).some((k) => ['analysis', 'semantic', 'looks_have', 'read_meta'].includes(k)), '和产品件数 / 目标有关的都重新来');
  assert.ok(!keys(ok, { type: 'talk' }).includes('looks'), '类型不同：穿搭重看');
  assert.ok(!keys(ok, { type: '' }).includes('looks'));
  assert.ok(!keys({ ...ok, looks: { detected: false } }, { type: 'outfit' }).includes('looks'), '上次没认出来的重看');
  assert.ok(!keys({ ...ok, bgm: { key: null, fallback: '分轨失败' } }, { type: 'outfit' }).includes('bgm'));
  assert.ok(keys({ ...ok, bgm: { key: null, fallback: '残留人声', checkKey: 'a_c.m4a' } }, { type: 'outfit' }).includes('bgm'));
  const half = keys({ ...ok, 'vision:1': { error: '超时' } }, { type: 'outfit' });
  assert.ok(half.includes('vision:0') && !half.includes('vision:1') && !half.includes('style') && !half.includes('textBoxes'), '有镜头要重看：文字和风格跟着重来');
  assert.equal(pickReusable({ ...ok, read_meta: { ...ok.read_meta, v: READ_VERSION - 1 } }, { type: 'outfit' }), null, '规则变了整套不用');
  assert.equal(pickReusable({ ...ok, read_meta: null }, { type: 'outfit' }), null, '以前的作品没记版本');
});

test('EARLY-1 镜头太多、要靠穿搭描述挑帧的不提前看穿搭', () => {
  const shots = (n, d) => Array.from({ length: n }, (_, i) => ({ start: i * d, end: (i + 1) * d }));
  assert.equal(canLookEarly(shots(1, 10), 32), true);
  assert.equal(canLookEarly(shots(32, 1), 32), true);
  assert.equal(canLookEarly(shots(33, 1), 32), false);
  assert.equal(canLookEarly(shots(11, 3), 32), false);
  assert.equal(canLookEarly([], 32), false);
});

test('PAR-1 同时跑：出错不再起新的、等在跑的收完再抛第一个错', async () => {
  const log = [];
  await assert.rejects(mapLimit([1, 2, 3, 4], 2, async (x) => { log.push(`s${x}`); await sleep(x === 1 ? 5 : 40); if (x === 1) throw new Error('第一个'); log.push(`e${x}`); }), /第一个/);
  assert.deepEqual(log, ['s1', 's2', 'e2']);
  let tail = false;
  await assert.rejects(allDone(Promise.reject(new Error('甲')), sleep(30).then(() => { tail = true; })), /甲/);
  assert.equal(tail, true, '等另一件做完才抛，不留尾巴');
  assert.deepEqual(await allDone(Promise.resolve(1), Promise.resolve(2)), [1, 2]);
});

async function boot(tag, { nProd = 2, durs = [1.5, 0.8, 0.8, 0.8] } = {}) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-spd${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { synthImage, synthVideo } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-spdsrc-'));
  db.run('INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,settings,created_at) VALUES(?,?,?,?,?,?,?,?,?)', 'acc_t', 't@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), '{}', T);
  await S.putFile('acc/acc_t/p.jpg', await synthImage(join(dir, 'p.jpg'), { color: 'red', width: 120, height: 160 }));
  for (let i = 1; i <= nProd; i++) {
    db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', `ast_${i}`, 'acc_t', 'product', `衣服${i}`, 'acc/acc_t/p.jpg', 'image/jpeg', T);
    db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', `prd_${i}`, 'acc_t', `衣服${i}`, '', '', JSON.stringify([`ast_${i}`]), T, T);
  }
  const src = await synthVideo(join(dir, 'src.mp4'), { scenes: durs.map((dur, i) => ({ dur, color: ['gray', 'navy', 'white', 'black', 'red'][i % 5] })), width: 180, height: 320, audio: 'none' });
  const add = async (pid, bid, item, type = 'outfit') => {
    db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,selected_benchmark_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      pid, 'acc_t', pid, '服饰鞋包', '自然流', '', 'douyin', 'benchmarks', 0, JSON.stringify({ videoType: type, videoTypeBy: 'user' }), 'making', bid, T, T);
    db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', bid, pid, 'acc_t', 'douyin', 'v_t', JSON.stringify({ id: 'v_t', title: '卡点变装', ...item }), 'selected', T);
    S.applyBrief(pid, Array.from({ length: nProd }, (_, i) => `@[衣服${i + 1}](product:prd_${i + 1})`).join(' '));
  };
  const key = 'acc/acc_t/proj/prj_1/bm_v_t/source.mp4';
  await S.putFile(key, src);
  await add('prj_1', 'bm_1', { saved: { key, at: T } });
  const calls = []; const slow = {};
  const llm = S.llm;
  S.llm = async (ctx, name, input, opt) => {
    const c = { name, start: performance.now(), input }; calls.push(c);
    if (slow[name]) await sleep(slow[name]);
    try {
      return name === 'looks'
        ? { isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: durs.map((_, i) => ({ id: i + 1, desc: `原片${i + 1}`, role: '主推' })), frames: opt.meta.frames.map((f) => ({ label: f.label, look: f.shot + 1 })) }
        : await llm(ctx, name, input, opt);
    } finally { c.end = performance.now(); }
  };
  const { makeContext, YieldSignal } = await import('../src/queue/index.js');
  const { analyzeHandler } = await import('../src/pipeline/analyze.js');
  const analyze = async (pid, bid) => {
    const job = queue.enqueue({ type: 'analyze_benchmark', accountId: 'acc_t', projectId: pid, payload: { projectId: pid, benchmarkId: bid } });
    for (let i = 0; i < 60; i++) {
      const e = await analyzeHandler(S).run(makeContext(queue, queue.get(job.id))).then((r) => { queue.complete(job.id, r); return null; }, (x) => x);
      if (!e) return job.id;
      if (!(e instanceof YieldSignal)) throw e;
      await sleep(20);
    }
    throw new Error('一直没做完');
  };
  return { app, db, S, queue, calls, slow, add, analyze, makeContext };
}
const names = (calls) => calls.map((c) => c.name).sort();

test('REUSE-2 再做一条：不重新看，只重新拆解；文件都在自己目录下，和第一次看的结果一样；换了件数照新的裁', { skip }, async () => {
  const { app, db, S, queue, calls, add, analyze } = await boot('a', { nProd: 3, durs: [1.5, 0.8, 0.8, 0.8, 0.8] });
  await analyze('prj_1', 'bm_1');
  assert.ok(names(calls).includes('looks') && names(calls).includes('shotVision'), String(names(calls)));
  const first = S.project('prj_1').storyboard;
  calls.length = 0;
  await add('prj_2', 'bm_2', { reuse: { projectId: 'prj_1', benchmarkId: 'bm_1' } });
  S.applyBrief('prj_2', '@[衣服1](product:prd_1) @[衣服2](product:prd_2)'); // 这次只选 2 件
  const jid = await analyze('prj_2', 'bm_2');
  assert.deepEqual(names(calls), ['analysis'], '只有拆解重新来');
  const sb = S.project('prj_2').storyboard;
  assert.deepEqual([first.outfitTrim.to, sb.outfitTrim.to, sb.looks.items.length], [4, 3, 3], '件数按这次选的算（开头那套不占）');
  assert.deepEqual(sb.shots.map((x) => [x.start, x.end]), first.shots.map((x) => [x.start, x.end]));
  assert.deepEqual(sb.styleAnchor, first.styleAnchor);
  assert.doesNotMatch(JSON.stringify(sb) + JSON.stringify(db.all('SELECT * FROM segments WHERE project_id=?', 'prj_2')), /prj_1/, '不引用上一条的文件');
  for (const k of [sb.source.storageKey, ...sb.shots.map((x) => x.keyframes.mid)]) { assert.match(k, /prj_2/); assert.ok(await S.storage.exists(k), k); }
  assert.equal(JSON.parse(db.get("SELECT item FROM benchmarks WHERE id='bm_2'").item).saved.via, 'reuse');
  assert.equal(queue.getStep(jid, 'read_meta').output.type, 'outfit', '这一条自己也能给下一条用');
  // 再做一条的再做一条；上一条的文件清掉也不影响这一条
  S.storage.removePrefix('acc/acc_t/proj/prj_1');
  calls.length = 0;
  await add('prj_3', 'bm_3', { reuse: { projectId: 'prj_2', benchmarkId: 'bm_2' } });
  await analyze('prj_3', 'bm_3');
  assert.deepEqual(names(calls), ['analysis']);
  await app.close();
});

test('REUSE-3 对不上就照常看：文件没了 / 别人的作品 / 别的原片 / 规则版本变了；类型换了只重看穿搭', { skip }, async () => {
  const { app, db, S, queue, calls, add, analyze } = await boot('b');
  const j1 = await analyze('prj_1', 'bm_1');
  const { reuseSource, seedFromPrevious } = await import('../src/pipeline/reuse.js');
  const src = 'acc/acc_t/proj/prj_1/bm_v_t/source.mp4';
  const go = async (n, item, type) => {
    calls.length = 0;
    await add(`prj_${n}`, `bm_${n}`, item, type);
    const job = queue.enqueue({ type: 'analyze_benchmark', accountId: 'acc_t', projectId: `prj_${n}`, payload: {} });
    const { makeContext } = await import('../src/queue/index.js');
    const p = S.project(`prj_${n}`); const bm = db.get('SELECT * FROM benchmarks WHERE id=?', `bm_${n}`); const it = JSON.parse(bm.item);
    const args = [S, makeContext(queue, job), p, bm, it, `acc/acc_t/proj/prj_${n}/bm_${it.id}`];
    return { seeded: await seedFromPrevious(...args), saved: await reuseSource(...args) };
  };
  const from = { projectId: 'prj_1', benchmarkId: 'bm_1' };
  let r = await go(2, { reuse: from }, 'talk');
  assert.ok(r.seeded.includes('vision:0') && !r.seeded.includes('looks'), '类型换了：穿搭不搬');
  assert.equal((await go(3, {})).seeded, null, '不是再做一条的不搬');
  r = await go(4, { id: 'v_other', reuse: from }); assert.deepEqual([r.seeded, r.saved], [null, null], '别的原片');
  db.run("UPDATE benchmarks SET account_id='acc_x' WHERE id='bm_1'");
  r = await go(5, { reuse: from }); assert.deepEqual([r.seeded, r.saved], [null, null], '别人的作品');
  db.run("UPDATE benchmarks SET account_id='acc_t' WHERE id='bm_1'");
  const meta = queue.getStep(j1, 'read_meta').output;
  queue.setStep(j1, 'read_meta', 'done', { ...meta, v: meta.v - 1 });
  r = await go(6, { reuse: from }); assert.equal(r.seeded, null, '规则变了要重看'); assert.ok(r.saved?.key.includes('prj_6'), '原片还能用，不用再下');
  queue.setStep(j1, 'read_meta', 'done', meta);
  S.cfg.analyze.reuse = false; r = await go(7, { reuse: from }); assert.deepEqual([r.seeded, r.saved], [null, null], '可以关掉'); S.cfg.analyze.reuse = true;
  await S.storage.remove(src);
  r = await go(8, { reuse: from }); assert.deepEqual([r.seeded, r.saved], [null, null], '文件没了');
  assert.equal(db.get("SELECT COUNT(*) n FROM job_steps WHERE job_id=(SELECT id FROM jobs WHERE project_id='prj_8')").n, 0, '没搬一半');
  await app.close();
});

test('ORDER-1 卡点变装：看穿搭和看镜头同时跑，拆解不等风格锚；风格锚晚到也写进分镜', { skip }, async () => {
  const { app, S, calls, slow, analyze } = await boot('c', { durs: [2.4, 2.4, 0.8, 0.8] }); // 前两个是长镜头：抽帧看，缩略图要另存
  Object.assign(slow, { shotVision: 250, looks: 250, styleAnchor: 900 });
  const put = S.putFile; let cur = 0, max = 0;
  S.putFile = async (k, f) => { if (!/\/looks\//.test(k)) return put(k, f); cur++; max = Math.max(max, cur); await sleep(30); try { return await put(k, f); } finally { cur--; } };
  await analyze('prj_1', 'bm_1');
  assert.ok(max > 1, '每套的缩略图同时传');
  for (const x of S.project('prj_1').storyboard.looks.items) assert.ok(await S.storage.exists(x.thumbKey), x.thumbKey);
  const at = (n) => calls.filter((c) => c.name === n);
  const [looks] = at('looks'); const [style] = at('styleAnchor'); const [an] = at('analysis');
  assert.ok(looks.start < Math.max(...at('shotVision').map((c) => c.end)), '看穿搭不等看镜头看完');
  assert.equal(at('looks').length, 1, '只看一次');
  assert.deepEqual(looks.input.outfits, [], '还没有穿搭描述时不写「没看到人」');
  assert.ok(an.start < style.end, '拆解不等风格锚');
  const sb = S.project('prj_1').storyboard;
  assert.ok(sb.analysis?.hook, '拆解写进分镜'); assert.ok(sb.styleAnchor?.textStyle, '风格锚写进分镜'); assert.equal(sb.outfitWhole, true);
  await app.close();
});

test('ORDER-2 看穿搭提前跑时主链路出错重试：不重复看、也不会把「没认出来」当结果', { skip }, async () => {
  const { app, S, calls, slow, analyze } = await boot('d');
  Object.assign(slow, { looks: 400 });
  const llm = S.llm; let boom = 1;
  S.llm = async (ctx, name, ...a) => { if (name === 'shotVision' && boom) { boom = 0; throw Object.assign(new Error('余额查询失败'), { code: 'INSUFFICIENT_CREDITS' }); } return llm(ctx, name, ...a); };
  await assert.rejects(analyze('prj_1', 'bm_1'), /余额查询失败/);
  await sleep(1200);
  // 同一个任务接着跑
  const { analyzeHandler } = await import('../src/pipeline/analyze.js'); const { makeContext } = await import('../src/queue/index.js');
  const q = app.ctx.queue; const job = app.ctx.db.get("SELECT id FROM jobs WHERE type='analyze_benchmark'");
  await analyzeHandler(S).run(makeContext(q, q.get(job.id)));
  assert.equal(calls.filter((c) => c.name === 'looks').length, 1, '看穿搭只花一次钱');
  assert.equal(S.project('prj_1').storyboard.looks.detected, true);
  await app.close();
});

test('STYLE-1 定妆照同时出：最多 6 张一起，每套拿到自己的衣服；余额不足就不再起新的', { skip }, async () => {
  const { app, db, S, queue, analyze, makeContext } = await boot('e', { nProd: 8, durs: [1.2, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7, 0.7] });
  await analyze('prj_1', 'bm_1');
  S.autoMapLooks('prj_1');
  const { stylingHandler } = await import('../src/pipeline/outfit-whole.js');
  const edit = S.providers.image.edit; let cur = 0, max = 0; const files = [];
  S.providers.image.edit = async (o) => { cur++; max = Math.max(max, cur); files.push(o.localFiles); await sleep(400); try { return await edit(o); } finally { cur--; } };
  const job = queue.enqueue({ type: 'styling', accountId: 'acc_t', projectId: 'prj_1', payload: { projectId: 'prj_1' } });
  await stylingHandler(S).run(makeContext(queue, job));
  const st = S.project('prj_1').styling;
  assert.equal(st.status, 'ready'); assert.equal(st.looks.length, 8); assert.equal(max, 6);
  for (const x of st.looks) assert.ok(await S.storage.exists(x.imageKey));
  assert.ok(files.every((f) => f.length === 3), '两张人物 + 一张衣服（开头那套是原片截图）');
  assert.equal(new Set(files.map((f) => f[2])).size, 8, '8 套各用各的衣服图');
  // 余额不足
  S.updateProject('prj_1', { styling: { ...st, looks: st.looks.map((x) => ({ ...x, imageStatus: 'pending' })) } });
  let n = 0; S.cfg.video.stylingConcurrency = 2;
  S.providers.image.edit = async () => { n++; await sleep(20); throw Object.assign(new Error('余额不足'), { code: 'INSUFFICIENT_CREDITS' }); };
  const j2 = queue.enqueue({ type: 'styling', accountId: 'acc_t', projectId: 'prj_1', payload: { projectId: 'prj_1' } });
  await assert.rejects(stylingHandler(S).run(makeContext(queue, j2)), /余额不足/);
  assert.equal(n, 2); assert.ok(S.project('prj_1').styling.looks.every((x) => x.imageStatus === 'pending'), '充值后接着出');
  await app.close();
});

test('VOICE-1 配音同时配 3 句：顺序不乱；中途失败，配好的留着，重试只补没配的', { skip }, async () => {
  const { app, db, S, queue, makeContext } = await boot('f');
  const lines = Array.from({ length: 7 }, (_, i) => ({ text: `第${i + 1}句话说的是这件衣服`, start: i * 2, end: i * 2 + 2 }));
  db.run('INSERT INTO scripts(id,project_id,version,lines,created_at) VALUES(?,?,?,?,?)', 'scr_1', 'prj_1', 1, JSON.stringify(lines), T);
  const syn = S.providers.tts.synthesize; let cur = 0, max = 0; const said = []; let fail = true;
  S.providers.tts.synthesize = async (o) => {
    cur++; max = Math.max(max, cur); said.push(o.text);
    await sleep(o.text.startsWith('第1句') ? 120 : 20);
    try { if (fail && o.text.startsWith('第4句')) throw new Error('模拟出错'); return await syn(o); } finally { cur--; }
  };
  const { voiceHandler } = await import('../src/pipeline/compose.js');
  const job = queue.enqueue({ type: 'voice', accountId: 'acc_t', projectId: 'prj_1', payload: { projectId: 'prj_1', quiet: true } });
  await assert.rejects(voiceHandler(S).run(makeContext(queue, job)), /模拟出错/);
  const kept = JSON.parse(db.get("SELECT voice FROM scripts WHERE id='scr_1'").voice).lines.map((x) => x.index);
  assert.ok(kept.includes(0) && !kept.includes(3), `配好的先存着：${kept}`);
  assert.deepEqual(kept, [...kept].sort((a, b) => a - b));
  fail = false; said.length = 0;
  await voiceHandler(S).run(makeContext(queue, job));
  assert.equal(said.length, 7 - kept.length, '只补没配的');
  assert.deepEqual(JSON.parse(db.get("SELECT voice FROM scripts WHERE id='scr_1'").voice).lines.map((x) => x.index), [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(max, 3);
  await app.close();
});
