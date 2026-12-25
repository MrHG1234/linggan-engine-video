// 2026-12-25 D106：卡点变装出片后逐套核对，换错的那一截只重做一次再接回去，不扣客户积分。
// 线上 prj_489ae326 / prj_05387fae 连着两条都在 5.52 秒那次转场只换了姿势没换衣服，后面顺延一套、最后一件没出来。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkTimes, parseSeen, cutFrame, tailFlash, fixPrompt } from '../src/pipeline/outfit-fix.js';
import { PROMPTS } from '../src/prompts/index.js';

const T = Date.now();
const skip = !process.env.FFMPEG_PATH;

test('FIX-1 核对：每套看正中那一刻；看图没给的不算错，0 = 哪张都不像；不把正确答案告诉模型', () => {
  const apps = [{ start: 0, end: 3.95 }, { start: 3.95, end: 4.467 }, { start: 6.567, end: 7.6 }];
  assert.deepEqual(checkTimes(apps, 7.083), [1.975, 4.209, 6.825], '最后一套只算到成片结尾');
  assert.deepEqual(parseSeen({ frames: [{ frame: 1, look: 2 }, { frame: '2', look: '0' }, { frame: 9, look: 1 }, { frame: 4, look: 8 }] }, 4, 3), [1, -1, null, null]);
  assert.deepEqual(parseSeen(null, 2, 3), [null, null]);
  const q = PROMPTS.outfitCheck.build({ looks: 7, frames: 3, expect: [5, 6, 7] });
  assert.match(q.user, /前面 7 张是定妆照/); assert.match(q.user, /后面 3 张是视频画面/); assert.doesNotMatch(q.user, /应该|正确/);
});

test('FIX-2 转场帧：附近有明显转场就用它，人物动作的小变化不算；结尾早切一帧认得出来', () => {
  // 线上那条量出来的数
  const m = { fps: 24, frames: 193, base: 1.47, cuts: [[86, 2], [94, 26.3], [107, 35.8], [120, 26.9], [132, 5.7], [144, 7.9], [157, 27.5], [169, 27], [182, 34.4]].map(([frame, peak]) => ({ frame, t: frame / 24, peak })) };
  assert.deepEqual([3.95, 5.517, 6.05, 6.567].map((t) => cutFrame(m, t)), [94, 132, 144, 157]);
  assert.equal(cutFrame({ ...m, cuts: [{ frame: 130, t: 130 / 24, peak: 3 }] }, 5.517), 132, '没有明显转场就用原来的时间');
  assert.equal(tailFlash(m, 6.567, 7.083), 169);
  assert.equal(tailFlash(m, 6.567, 7.6), 182, '另一种长度同理');
  assert.equal(tailFlash(m, 6.567, 7.4), null, '离结尾远的是正常转场');
});

test('FIX-3 补换的提示词：只换衣服妆造，其余照刚生成的那一截；图片编号和发图顺序一致', () => {
  const looks = ['粉T白裤', '中山装', '短外套', '蝴蝶旗袍', '素缎旗袍', '黑旗袍', '灰西装'].map((outfit, i) => ({ outfit, styleText: `发型：发${i}\n妆容：妆${i}\n发饰和首饰：饰${i}\n鞋子：鞋${i}` }));
  const r = fixPrompt({ parts: [{ idx: 4, at: 0 }, { idx: 5, at: 0.5 }, { idx: 6, at: 1.042 }], genSec: 2, looks });
  assert.deepEqual(r.used, [4, 5, 6]);
  assert.match(r.prompt, /^参考@视频1生成同一条视频，只换人物身上的衣服/);
  assert.match(r.prompt, /0\.00~0\.50秒：@图片1的样子（素缎旗袍；发4；鞋4）/);
  assert.match(r.prompt, /第2次转场（@视频1第1\.04秒那一次）→ 1\.04~2\.00秒变成@图片3的样子（灰西装；发6；鞋6）/);
  const one = fixPrompt({ parts: [{ idx: 3, at: 0 }], genSec: 2, looks });
  assert.match(one.prompt, /换成下面这一套/); assert.doesNotMatch(one.prompt, /@图片1~|转场都和/);
  const again = fixPrompt({ parts: [{ idx: 1, at: 0 }, { idx: 2, at: 0.5 }, { idx: 1, at: 1 }], genSec: 2, looks });
  assert.deepEqual(again.used, [1, 2]); assert.match(again.prompt, /第2次转场.*@图片1的样子（中山装/);
});

test('FIX-4 真跑：漏换一套 → 只重做那一截、接回去、不扣积分；本来就对的不重做；补不好就提示客户', { skip }, async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { synthVideo, synthImage, ffmpeg, probe } = await import('@lj/media');
  const { makeContext, YieldSignal } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const { candTip } = await import('../src/routes/index.js');
  const dir = mkdtempSync(join(tmpdir(), 'lj-fixsrc-'));
  const RGB = { blue: [0, 0, 255], red: [255, 0, 0], white: [255, 255, 255], lime: [0, 255, 0] }; const names = Object.keys(RGB);
  const near = (c) => names.map((n) => [n, RGB[n].reduce((s, v, i) => s + (v - c[i]) ** 2, 0)]).sort((a, b) => a[1] - b[1])[0][0];
  let k = 0;
  const colorOf = async (args) => { const o = join(dir, `px${k++}.rgb`); await ffmpeg([...args, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', o]); return near([...readFileSync(o)]); };
  const at = (f, n) => colorOf(['-i', f, '-vf', `select='eq(n,${n})',scale=1:1`]);
  const video = (name, scenes) => synthVideo(join(dir, `${name}.mp4`), { scenes: scenes.map(([color, dur]) => ({ color, dur })), width: 180, height: 320, fps: 24, audio: 'tone' });
  const [good, missed, patch, badPatch] = await Promise.all([
    video('good', [['blue', 2.4], ['red', 0.8], ['white', 0.8], ['lime', 1.2]]),
    video('missed', [['blue', 2.4], ['red', 1.6], ['white', 0.75], ['lime', 0.45]]), // 第 3 套没换，后面顺延；结尾早切一帧
    video('patch', [['white', 0.8], ['lime', 1.25]]), video('badpatch', [['red', 0.8], ['white', 1.25]]),
  ]);
  db.run('INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,settings,created_at) VALUES(?,?,?,?,?,?,?,?,?)', 'acc_f', 'f@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), '{}', T);
  for (const n of names) await S.putFile(`acc/acc_f/look_${n}.jpg`, await synthImage(join(dir, `look_${n}.jpg`), { color: n, width: 120, height: 200 }));
  const cuts = [0, 2.4, 3.2, 4, 4.8];
  const items = names.map((n, i) => ({ id: i + 1, desc: n, role: i ? '主推' : '变装前', ranges: [[cuts[i], cuts[i + 1]]], seconds: cuts[i + 1] - cuts[i] }));
  const looks = { detected: true, kind: '卡点变装', items, runs: items.map((x) => ({ look: x.id, start: x.ranges[0][0], end: x.ranges[0][1], approx: false })), changes: [1, 2, 3].map((i) => ({ at: cuts[i], from: i, to: i + 1 })) };
  const styling = { status: 'ready', scene: '墙面换成米白色', opening: '站定看镜头', looks: names.map((n, i) => ({ lookId: i + 1, role: items[i].role, kind: i ? 'product' : 'plain', outfit: `${n}衣服`, styleText: `发型：发${i}`, imageKey: `acc/acc_f/look_${n}.jpg`, imageStatus: 'ready' })) };
  const engine = S.providers.video.primary; S.providers.video.get = () => engine;
  S.modelUrl = async (key) => 'mock://' + key;
  const asked = []; const llm0 = S.llm;
  // 看图的替身：真的去看抽出来的画面是什么颜色，对应到同色的定妆照
  S.llm = async (ctx, task, params, opts) => {
    if (task !== 'outfitCheck') return llm0(ctx, task, params, opts);
    const see = async (im) => { const f = join(dir, `im${k++}.jpg`); writeFileSync(f, Buffer.from(im.url.split(',')[1], 'base64')); return colorOf(['-i', f, '-vf', 'scale=1:1']); };
    const seen = []; for (const im of opts.images) seen.push(await see(im));
    const pics = seen.slice(0, params.looks), frames = seen.slice(params.looks); asked.push(frames.join(','));
    assert.equal(opts.free, true, '核对不扣客户积分');
    return { frames: frames.map((c, i) => ({ frame: i + 1, look: pics.indexOf(c) + 1 })) };
  };
  const run = async (id, polls) => {
    const pid = `prj_${id}`, clip = `acc/acc_f/proj/${pid}/clip.mp4`; asked.length = 0;
    await S.putFile(clip, good);
    db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,storyboard,styling,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', pid, 'acc_f', id, '服饰鞋包', '自然流', '', 'douyin', 'make', 0, '{}', 'making',
      JSON.stringify({ source: { durationSec: 4.8 }, shots: [], texts: [], narration: { present: false }, outfitWhole: true, looks }), JSON.stringify(styling), T, T);
    db.run('INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,clip_key,has_face,part,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)', `seg_${id}`, pid, 0, 0, 4.8, 4.8, 'pending', '[]', clip, 0, '卡点变装（整条一次生成）', T);
    const subs = [];
    engine.submit = async (x) => { subs.push(x); if (polls[`t${subs.length}`] === 'reject') throw new Error('拒收'); return { taskId: `t${subs.length}` }; };
    engine.poll = async (t) => { const v = polls[t]; const x = Array.isArray(v) ? v.shift() : v; return typeof x === 'string' && x.endsWith('.mp4') ? { status: 'succeeded', videoUrl: pathToFileURL(x).href } : { status: x, error: x === 'failed' ? new Error('模拟失败') : null }; };
    const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_f', projectId: pid, payload: { projectId: pid, segmentId: `seg_${id}` } });
    let yields = 0;
    for (let i = 0; i < 8; i++) {
      const e = await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (x) => x);
      if (!e) break;
      if (!(e instanceof YieldSignal)) throw e; yields++;
    }
    const cand = db.get('SELECT * FROM candidates WHERE segment_id=?', `seg_${id}`); const qc = JSON.parse(cand.qc);
    assert.equal(cand.status, 'succeeded'); assert.equal(db.get('SELECT status FROM segments WHERE id=?', `seg_${id}`).status, 'preview_ready');
    const file = join(dir, `${id}_out.mp4`); await S.storage.download(cand.video_key, file);
    return { subs, yields, cand, qc, file, asked: [...asked], tip: candTip(qc, cand.score), cost: db.all('SELECT label,credits,cost_yuan FROM cost_ledger WHERE project_id=? ORDER BY rowid', pid) };
  };

  // 漏换：只重做后两套那一截（最少 2 秒），等结果时让出位置、回来不重复提交
  const a = await run('fix', { t1: missed, t2: ['running', patch] });
  assert.deepEqual(a.asked, ['blue,red,red,white', 'red,white', 'white,lime'], '先全看 → 对不上的再看一次 → 补完再核对');
  assert.equal(a.subs.length, 2); assert.equal(a.yields, 1);
  assert.equal(a.subs[1].durationSec, 2); assert.match(a.subs[1].videoUrl, /_fixref\.mp4$/);
  assert.deepEqual(a.subs[1].images.map((x) => x.url), ['mock://acc/acc_f/look_white.jpg', 'mock://acc/acc_f/look_lime.jpg']);
  assert.match(a.cand.video_key, /whole_r0_fix\.mp4$/); assert.equal(a.qc.score, 1); assert.equal(a.tip, null);
  assert.deepEqual(await Promise.all([30, 60, 75, 79, 94, 98, 114].map((n) => at(a.file, n))), ['blue', 'red', 'red', 'white', 'white', 'lime', 'lime'], '前面不动，后两套换对，结尾不闪');
  const [pa, pm] = await Promise.all([probe(a.file), probe(missed)]);
  assert.equal(pa.hasAudio, true); assert.ok(Math.abs(pa.duration - pm.duration) < 0.1, `长度不变：${pa.duration} / ${pm.duration}`);
  const fee = a.cost.find((x) => x.label === '补换没换对的衣服');
  assert.ok(fee.cost_yuan > 0 && fee.credits === 0, '成本照记、不扣客户积分');

  // 本来就对：不重做
  const b = await run('ok', { t1: good });
  assert.deepEqual([b.subs.length, b.asked.length, b.qc.score, b.tip], [1, 1, 1, null]); assert.match(b.cand.video_key, /whole_r0\.mp4$/);
  assert.equal(a.cost.reduce((s, x) => s + x.credits, 0), b.cost.reduce((s, x) => s + x.credits, 0), '补换过的和没补换的，客户花的积分一样');

  // 补了还是错 / 没生成出来 / 没提交成功：只试一次，照样出片，并提示客户哪几套没换对
  for (const [id, polls] of [['still', { t1: missed, t2: badPatch }], ['down', { t1: missed, t2: 'failed' }], ['reject', { t1: missed, t2: 'reject' }]]) {
    const c = await run(id, polls);
    assert.equal(c.subs.length, 2, id); assert.ok(c.qc.score < 0.75, id); assert.match(c.tip, /第 3 套「white衣服」/, id);
    assert.equal(await at(c.file, 114), 'white', `${id}：结尾多出来的那一帧也去掉`);
  }
  // 太长的不自动做；开关关掉就不核对
  S.cfg.video.outfitFixMaxSec = 1; const d = await run('long', { t1: missed }); assert.equal(d.subs.length, 1); assert.match(d.tip, /没换对/);
  S.cfg.video.outfitFix = false; const e = await run('off', { t1: missed }); assert.deepEqual([e.subs.length, e.asked.length], [1, 0]);
  await app.close();
});
