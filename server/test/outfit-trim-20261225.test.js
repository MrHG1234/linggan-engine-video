// 2026-12-25 D102（用户定）：
//   ① 衣服不够不再停下来等：只 @ 了 N 件就只换 N 套（开头那套和原片一样、不占件数，D104），后面的原片不用
//   ② 定妆照出好直接做视频，不用客户确认；有哪张没出来先自动再出一次，还不行才停
//   ③ 原片标题照原样放回去（线上 prj_fb030d2b：D101 改成只擦不加后，开头「答应我！这个春天就这么穿」整个没了）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trimLooks, lookSpansOf } from '@lj/shared';
import { buildAss, overlayEvents } from '@lj/media';
import { calibrateTexts, rowsByShape, keepsOriginalTexts, originalContract, textRows, collectTexts, styledOverlays, textsInSegment } from '../src/pipeline/texts.js';
import { baseLen } from '../src/pipeline/timeline.js';

const T = Date.now();
// 线上那条的真实换装点：第 1 套 3.95 秒，后面每套约 0.52 秒，共 13 套
const CUTS = [0, 3.95, 4.467, 4.983, 5.517, 6.05, 6.567, 7.083, 7.6, 8.117, 8.633, 9.15, 9.683, 10.216];
const looksOf = (cuts = CUTS, firstRole = '主推') => {
  const runs = cuts.slice(0, -1).map((a, i) => ({ look: i + 1, start: a, end: cuts[i + 1], approx: false }));
  return { detected: true, kind: '卡点变装', runs, changes: runs.slice(1).map((r, i) => ({ at: r.start, from: i + 1, to: i + 2 })),
    items: runs.map((r, i) => ({ id: i + 1, desc: `第${i + 1}套`, role: i ? '搭配展示' : firstRole, ranges: [[r.start, r.end]], seconds: r.end - r.start })) };
};

test('TRIM-1：6 件衣服、原片 13 套 → 只留前 6 套，截在第 7 套出现那一帧', () => {
  const r = trimLooks(looksOf(), 6);
  assert.deepEqual([r.from, r.to, r.cutAt], [13, 6, 6.567]);
  assert.deepEqual(r.looks.items.map((x) => x.id), [1, 2, 3, 4, 5, 6]);
  assert.equal(r.looks.changes.length, 5); assert.equal(r.looks.runs.at(-1).end, 6.567);
  assert.equal(lookSpansOf(r.looks, 0, r.cutAt).length, 6);
  assert.equal(looksOf().items.length, 13, '不改原来的对象');
});

test('TRIM-2：够用不裁；一件都没有、或裁完只剩一套不裁（照旧停下来问）；变装前那套不占件数；一次最多 10 套', () => {
  assert.equal(trimLooks(looksOf(), 13), null);
  assert.equal(trimLooks(looksOf(), 0), null);
  assert.equal(trimLooks(looksOf(), 1), null, '只有 1 件看不出换装');
  assert.equal(trimLooks({ detected: false }, 3), null);
  const before = trimLooks(looksOf(CUTS, '变装前'), 1);
  assert.deepEqual([before.to, before.cutAt], [2, 4.467], '变装前 + 1 件 = 两套');
  assert.equal(trimLooks(looksOf(), 13, { maxItems: 10 }).to, 10);
  assert.equal(trimLooks(looksOf(), 12, { maxItems: 10 }).cutAt, 8.633);
});

test('TRIM-3：前面的套后来又出现：截点之后的那次不算', () => {
  const L = looksOf([0, 2, 3, 4, 5]);
  L.items[0].ranges.push([5, 6]); L.runs.push({ look: 1, start: 5, end: 6 }); L.changes.push({ at: 5, from: 4, to: 1 });
  const r = trimLooks(L, 3);
  assert.equal(r.cutAt, 4);
  assert.deepEqual(r.looks.items[0].ranges, [[0, 2]]); assert.equal(r.looks.items[0].seconds, 2);
  assert.ok(r.looks.runs.every((x) => x.end <= 4)); assert.ok(r.looks.changes.every((x) => x.at < 4));
  assert.equal(baseLen({ outfitTrim: { cutAt: 4 }, source: { durationSec: 6 } }), 4, '后面算成片长度按截点');
  assert.equal(baseLen({ source: { durationSec: 6 } }), 6);
});

const title = { id: 't0_0', shotIndex: 0, text: '答应我！这个春天就这么穿', box: { x: 0.218, y: 0.498, w: 0.56, h: 0.094 }, style: '标题', start: 0, end: 3.97 };
test('TITLE-1：卡点变装的标题照原样放回去；其他类型和自己的口播稿照旧', () => {
  assert.equal(keepsOriginalTexts({ storyboard: { outfitWhole: true }, settings: {} }), true);
  assert.equal(keepsOriginalTexts({ storyboard: {}, settings: { videoType: 'outfit' } }), true, '没走整条生成的变装也一样');
  assert.equal(keepsOriginalTexts({ storyboard: { productWhole: true }, settings: { videoType: 'product' } }), false);
  assert.equal(keepsOriginalTexts({ storyboard: { timeline: { custom: true } }, settings: { videoType: 'outfit' } }), false);
  assert.equal(keepsOriginalTexts(null), false);
  const [c] = originalContract([title], { changes: looksOf().changes });
  assert.deepEqual([c.action, c.text, c.verbatim, c.end], ['keep', '答应我！这个春天就这么穿', true, 3.95], '一字不改；结束时间贴到换装点，不多留一帧');
  assert.equal(textsInSegment([title], { start: 0, end: 10, duration: 10 }).length, 1, '参考视频照样擦，不会叠成两行');
});

test('TITLE-2：没擦掉的、商品标签 / 价格 / 水印不放；没人说话时画面上的字幕放回去，有人说话的不放；违禁词不放', () => {
  const mk = (id, x) => ({ ...title, id, ...x });
  const act = (list, o) => originalContract(list, o).map((x) => x.action);
  assert.deepEqual(act([mk('a', { boxUnsure: true }), mk('b', { style: '标签' }), mk('c', { style: '价格' }), mk('d', { style: '其他' }), mk('e', { style: '花字' })]), ['delete', 'delete', 'delete', 'delete', 'keep']);
  assert.deepEqual(act([mk('a', { style: '字幕' })]), ['keep']);
  assert.deepEqual(act([mk('a', { style: '字幕' })], { speaking: true }), ['delete']);
  assert.deepEqual(act([mk('a', { text: '全网第一最便宜' })]), ['delete']);
  assert.deepEqual(originalContract([]), []);
});

test('TITLE-4：认出标题那一帧没认全每一行 → 用别的帧补断行；都认不全就看框有几行高', async () => {
  const both = [{ text: '答应我！', box: [0.38, 0.5, 0.6, 0.54] }, { text: '这个春天就这么穿', box: [0.23, 0.55, 0.77, 0.59] }];
  const one = [{ text: '答应我！这个春天就这么穿', box: [0.22, 0.498, 0.78, 0.592] }]; // 两行认成一条
  const item = { id: 'a', text: title.text, refT: 0.1, shotStart: 0, shotEnd: 4 };
  const run = async (at) => (await calibrateTexts([item], async (t) => at(t))).a.lines;
  assert.deepEqual(await run((t) => (t < 1 ? one : both)), ['答应我！', '这个春天就这么穿']);
  assert.deepEqual(await run(() => one), ['答应我！', '这个春天就这么穿'], '哪一帧都没分行：按框的高度断');
  assert.equal(rowsByShape(title.text, { x: 0.1, y: 0.5, w: 0.8, h: 0.045 }), null, '本来就是一行的不断');
  assert.equal(rowsByShape('这个春天就这么穿', { x: 0.2, y: 0.5, w: 0.56, h: 0.095 }), null, '中间没有标点不乱断');
  assert.deepEqual(rowsByShape('春天到了，答应我！这么穿', { x: 0.2, y: 0.5, w: 0.5, h: 0.1 }), ['春天到了，', '答应我！这么穿']);
});

test('TITLE-3：断行照原片；对不齐就不断行；位置和时间不被统一排版挪走', () => {
  const ocr = [{ text: '这个春天就这么穿', box: [0.23, 0.545, 0.77, 0.58] }, { text: '答应我', box: [0.39, 0.51, 0.62, 0.54] }, { text: 'SALE', box: [0.1, 0.1, 0.2, 0.12] }];
  assert.deepEqual(textRows(title.text, ocr), ['答应我！', '这个春天就这么穿'], '标点跟着前一行走');
  assert.equal(textRows(title.text, ocr.slice(0, 1)), null);
  assert.equal(textRows('答应我', [ocr[1]]), null, '只有一行不用断');
  assert.deepEqual(textRows('春天 新品 上新', [{ text: '春天', box: [0.1, 0.1, 0.2, 0.14] }, { text: '新品', box: [0.3, 0.1, 0.4, 0.14] }, { text: '上新', box: [0.1, 0.2, 0.2, 0.24] }]), ['春天 新品', '上新'], '同一行的两块并在一起');
  const texts = collectTexts([{ index: 0, start: 0, end: 10, vision: { texts: [{ text: title.text, box: title.box, style: '标题', span: [0, 3.97], lines: ['答应我！', '这个春天就这么穿'] }] } }]);
  const [o] = styledOverlays(originalContract(texts), null);
  assert.deepEqual([o.text, o.box, o.start, o.end, o.exact], ['答应我！\n这个春天就这么穿', title.box, 0, 3.97, true]);
  const [ev] = overlayEvents([o], { width: 1080, height: 1920, font: 'Noto Sans CJK SC' });
  const fs = Number(ev.match(/\\fs(\d+)/)[1]);
  const w = (fs * 0.69 * 8) / 1080;
  assert.ok(w > 0.52 && w <= 0.56, `字的宽度和原片一样（原片约 0.54）：${w}`);
  assert.match(ev, /答应我！\\N这个春天就这么穿/);
  assert.doesNotMatch(buildAss([], { overlays: [{ text: 'A', start: 0, end: 1 }] }), /\\N/);
  // 不是照原样放的字，字号算法不变
  assert.equal(overlayEvents([{ text: '标题', start: 0, end: 1, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.055 } }])[0].match(/\\fs(\d+)/)[1], '87');
});

// ———————————————— 真跑一遍：看原视频裁剪 → 定妆照 → 直接做视频 ————————————————

async function boot(tag, nProd, durs) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-trim${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { synthImage, synthVideo } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-trimsrc-'));
  db.run('INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,settings,created_at) VALUES(?,?,?,?,?,?,?,?,?)', 'acc_t', 't@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), '{}', T);
  await S.putFile('acc/acc_t/p.jpg', await synthImage(join(dir, 'p.jpg'), { color: 'red', width: 120, height: 160 }));
  for (let i = 1; i <= nProd; i++) {
    db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', `ast_${i}`, 'acc_t', 'product', `衣服${i}`, 'acc/acc_t/p.jpg', 'image/jpeg', T);
    db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', `prd_${i}`, 'acc_t', `衣服${i}`, '', '', JSON.stringify([`ast_${i}`]), T, T);
  }
  const src = await synthVideo(join(dir, 'src.mp4'), { scenes: durs.map((dur, i) => ({ dur, color: ['gray', 'navy', 'white', 'black', 'red'][i % 5] })), width: 180, height: 320, audio: 'none' });
  await S.putFile('acc/acc_t/proj/prj_t/src.mp4', src);
  db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,selected_benchmark_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    'prj_t', 'acc_t', 't', '服饰鞋包', '自然流', '', 'douyin', 'benchmarks', 0, JSON.stringify({ videoType: 'outfit', videoTypeBy: 'user' }), 'making', 'bm_t', T, T);
  db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'bm_t', 'prj_t', 'acc_t', 'douyin', 'v_t', JSON.stringify({ id: 'v_t', title: '卡点变装', saved: { key: 'acc/acc_t/proj/prj_t/src.mp4', at: T } }), 'selected', T);
  S.applyBrief('prj_t', Array.from({ length: nProd }, (_, i) => `@[衣服${i + 1}](product:prd_${i + 1})`).join(' '));
  // 看穿搭：每个镜头一套
  const llm = S.llm;
  S.llm = (ctx, name, input, opt) => (name === 'looks'
    ? Promise.resolve({ isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: durs.map((_, i) => ({ id: i + 1, desc: `原片${i + 1}`, role: '主推' })), frames: opt.meta.frames.map((f) => ({ label: f.label, look: f.shot + 1 })) })
    : llm(ctx, name, input, opt));
  const { makeContext, YieldSignal, WaitSignal } = await import('../src/queue/index.js');
  const run = async (handler, job) => {
    for (let i = 0; i < 60; i++) {
      const e = await handler.run(makeContext(queue, queue.get(job.id))).then(() => null, (x) => x);
      if (!(e instanceof YieldSignal)) return e;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('一直没做完');
  };
  const analyze = async () => {
    const { analyzeHandler } = await import('../src/pipeline/analyze.js');
    const e = await run(analyzeHandler(S), queue.enqueue({ type: 'analyze_benchmark', accountId: 'acc_t', projectId: 'prj_t', payload: { projectId: 'prj_t', benchmarkId: 'bm_t' } }));
    if (e) throw e;
  };
  return { app, db, S, queue, run, analyze, makeContext, YieldSignal, WaitSignal };
}

test('FLOW-1：5 套的原片只 @ 了 3 件 → 开头那套照原片、再换 3 套，后面裁掉；不停下来问、定妆照出好不等确认，直接开始做视频', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { app, db, S, queue, run, analyze, makeContext, YieldSignal } = await boot('a', 3, [1.5, 0.8, 0.8, 0.8, 0.8]);
  await analyze();
  let p = S.project('prj_t');
  const sb = p.storyboard;
  assert.equal(sb.outfitWhole, true, '仍是整条一次生成');
  assert.deepEqual([sb.outfitTrim.from, sb.outfitTrim.to, sb.looks.items.length, sb.outfitTrim.capped], [5, 4, 4, undefined]);
  assert.ok(Math.abs(sb.outfitTrim.cutAt - 3.9) < 0.1, String(sb.outfitTrim.cutAt));
  const segs = db.all("SELECT * FROM segments WHERE project_id='prj_t'");
  assert.equal(segs.length, 1); assert.equal(segs[0].end, sb.outfitTrim.cutAt);
  const { probe } = await import('@lj/media');
  const clip = await S.localCopy(segs[0].clip_key, mkdtempSync(join(tmpdir(), 'lj-trimclip-')));
  assert.ok(Math.abs((await probe(clip)).duration - sb.outfitTrim.cutAt) < 0.12, '交给视频生成的原片也只有前面这一截');

  const { makeHandler } = await import('../src/pipeline/make.js');
  const { stylingHandler } = await import('../src/pipeline/outfit-whole.js');
  const { projectView } = await import('../src/routes/index.js');
  const job = queue.enqueue({ type: 'make', accountId: 'acc_t', projectId: 'prj_t', payload: { projectId: 'prj_t' } });
  const step = () => makeHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (e) => e);
  assert.ok((await step()) instanceof YieldSignal, '在等定妆照，不是等客户');
  p = S.project('prj_t');
  assert.deepEqual(Object.values(p.look_map.items).map((x) => x.productId || x.kind), ['plain', 'prd_1', 'prd_2', 'prd_3']);
  assert.ok(!p.settings.needLooks, '没有停下来问');
  const st = db.get("SELECT * FROM jobs WHERE type='styling'");
  assert.equal(await run(stylingHandler(S), st), null);
  db.run("UPDATE jobs SET status='succeeded' WHERE id=?", st.id);
  assert.ok(!S.project('prj_t').settings.needStyling, '出好不停');
  await step();
  p = S.project('prj_t');
  assert.equal(p.styling.looks.length, 4); assert.ok(p.styling.confirmedAt, '直接往下做');
  assert.ok(db.get("SELECT COUNT(*) n FROM jobs WHERE type='write_script'").n >= 1, '进了下一步');
  assert.equal(db.get("SELECT COUNT(*) n FROM notifications WHERE kind='action'").n, 0, '没有要客户处理的事');
  const v = await projectView(S, 'prj_t');
  assert.deepEqual([v.looks.trim.from, v.looks.trim.to, v.looks.need, v.looks.waiting, v.styling.waiting], [5, 4, 3, false, false]);
  await app.close();
});

test('FLOW-2：定妆照没出来 → 自动再出一次；还不行才停；客户补好后自动接着做', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { app, db, S, queue, run, analyze, makeContext, YieldSignal, WaitSignal } = await boot('b', 2, [1.5, 0.8, 0.8, 0.8]);
  await analyze();
  assert.ok(S.project('prj_t').storyboard.outfitTrim.cutAt > 2);
  const { makeHandler } = await import('../src/pipeline/make.js');
  const { stylingHandler } = await import('../src/pipeline/outfit-whole.js');
  const edit = S.providers.image.edit; let calls = 0;
  S.providers.image.edit = async () => { calls++; throw new Error('出图失败'); };
  const job = queue.enqueue({ type: 'make', accountId: 'acc_t', projectId: 'prj_t', payload: { projectId: 'prj_t' } });
  const step = () => makeHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (e) => e);
  const styling = async () => { const j = db.get("SELECT * FROM jobs WHERE type='styling' AND status='queued'"); assert.ok(j, '排了出定妆照'); assert.equal(await run(stylingHandler(S), j), null); db.run("UPDATE jobs SET status='succeeded' WHERE id=?", j.id); };
  assert.ok((await step()) instanceof YieldSignal);
  await styling();
  assert.ok((await step()) instanceof YieldSignal, '第一次没出来：自动再出');
  await styling();
  assert.equal(calls, 6, '三张各试两次');
  const e = await step();
  assert.ok(e instanceof WaitSignal && e.reason === 'styling', String(e));
  queue.setWaiting(job.id, 'styling');
  assert.equal(S.project('prj_t').settings.needStyling, true);
  assert.equal(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE kind='video'").n, 0);
  // 客户在制作页点「重出这张」（接口把它标成等着出并排任务）
  S.providers.image.edit = edit;
  const cur = S.project('prj_t').styling;
  S.updateProject('prj_t', { styling: { ...cur, looks: cur.looks.map((x) => ({ ...x, imageStatus: 'pending' })) } });
  S.flow.styling('prj_t');
  await styling();
  assert.equal(queue.get(job.id).status, 'queued', '都出齐了自动接着做');
  await step();
  assert.ok(S.project('prj_t').styling.confirmedAt); assert.equal(S.project('prj_t').settings.needStyling, false);
  await app.close();
});

test('FLOW-3：衣服够就整条都做，不裁', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { app, S, analyze } = await boot('c', 4, [1.5, 0.8, 0.8, 0.8]);
  await analyze();
  const sb = S.project('prj_t').storyboard;
  assert.equal(sb.outfitTrim, undefined); assert.equal(sb.looks.items.length, 4); assert.equal(sb.outfitWhole, true);
  await app.close();
});

test('FLOW-4：12 套 12 件 → 一次最多 10 套，只做前 10 套并标明是上限，不说衣服不够', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { app, S, analyze } = await boot('d', 12, Array(12).fill(0.8));
  await analyze();
  const sb = S.project('prj_t').storyboard;
  assert.deepEqual([sb.outfitTrim.from, sb.outfitTrim.to, sb.outfitTrim.capped, sb.looks.items.length], [12, 10, true, 10]);
  assert.equal(sb.outfitWhole, true);
  await app.close();
});
