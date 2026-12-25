// 2026-12-25 D104（用户定）：卡点变装开头那一套是「变装前」——模特先穿和原视频一样的衣服，第一次转场才换成客户选的。
// 线上 prj_05387fae：13 套没有一套被 AI 标成变装前，第 1 件客户的衣服一开场就穿上了。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { markBefore, trimLooks } from '@lj/shared';
import { appearances, isBeatOutfit, lookbookPrompt, wholeOutfitPrompt } from '../src/pipeline/outfit-whole.js';
import { buildPrompt } from '../src/pipeline/render.js';
import { PROMPTS } from '../src/prompts/index.js';

const T = Date.now();
const CUTS = [0, 3.95, 4.467, 4.983, 5.517, 6.05, 6.567, 7.083, 7.6, 8.117, 8.633, 9.15, 9.683, 10.216];
const looksOf = (cuts = CUTS, roles = []) => {
  const runs = cuts.slice(0, -1).map((a, i) => ({ look: i + 1, start: a, end: cuts[i + 1], approx: false }));
  return { detected: true, kind: '卡点变装', runs, changes: runs.slice(1).map((r, i) => ({ at: r.start, from: i + 1, to: i + 2 })),
    items: runs.map((r, i) => ({ id: i + 1, desc: `第${i + 1}套`, role: roles[i] || '主推', ranges: [[r.start, r.end]], seconds: r.end - r.start })) };
};

test('BEFORE-1 开头那套一律算变装前，不看 AI 怎么标；13 套 6 件 → 开头 + 6 套，截在第 8 套出现那一帧', () => {
  const src = looksOf();
  const m = markBefore(src, { outfit: true });
  assert.deepEqual(m.items.map((x) => x.role), ['变装前', ...Array(12).fill('主推')]);
  assert.equal(src.items[0].role, '主推', '不改原来的对象');
  assert.equal(isBeatOutfit(m, 7.083), true);
  const r = trimLooks(m, 6, { maxItems: 10 });
  assert.deepEqual([r.from, r.to, r.cutAt], [13, 7, 7.083]);
  assert.equal(trimLooks(m, 12), null, '12 件正好够换 12 次');
  assert.deepEqual([trimLooks(m, 12, { maxItems: 10 }).to, trimLooks(m, 1).cutAt], [10, 4.467]);
  // 全标成变装前就没有一套能换了：后面的照常换
  assert.deepEqual(markBefore(looksOf([0, 2, 4], ['变装前', '变装前']), { outfit: true }).items.map((x) => x.role), ['变装前', '主推']);
  // 没定类型、看成一件件展示的不动；类型定了就算
  const show = { ...looksOf([0, 5, 10]), kind: '多款展示' };
  assert.equal(markBefore(show), show);
  assert.equal(markBefore(show, { outfit: true }).items[0].role, '变装前');
  assert.equal(markBefore(looksOf([0, 5, 10])).items[0].role, '变装前');
  assert.deepEqual(markBefore({ detected: false }), { detected: false });
  // 裁完不到 2 秒：视频模型做不了，照旧停下来问
  assert.equal(trimLooks(markBefore(looksOf([0, 0.6, 1.2, 1.8, 2.4]), { outfit: true }), 1), null);
});

test('BEFORE-2 提示词：开头写明还没换装、穿原片那套；和验收过的那一版相比只多这一句', () => {
  const g = JSON.parse(readFileSync(new URL('./fixtures/outfit-golden-20261219.json', import.meta.url), 'utf8'));
  const cuts = [0, 4.267, 4.8, 5.367, 5.867, 6.4, 7.0, 7.533, 8.067, 8.846];
  const apps = appearances(looksOf(cuts)).map((a, i) => ({ ...a, idx: i }));
  const names = ['白T恤牛仔裤', '黑色盘扣短外套配白立领衬衫', '红色刺绣中式立领外套', '素缎盘扣旗袍', '黑色镶边旗袍', '红色夹克配深色牛仔裤', '白色中山装套装', '灰色羊毛西装外套', '蝴蝶刺绣真丝旗袍'];
  const whole = wholeOutfitPrompt({ scene: '墙面换成米白色', opening: '0~2.0秒靠在门框边。', apps, names, total: 8.846, before: true });
  const add = '，这时还没换装，穿的就是@视频1这段时间里的那套衣服（款式、颜色和搭配都和@视频1一样），到第一次转场才换成下一套';
  assert.equal(whole.split(add).length, 2);
  assert.equal(whole.replace(add, ''), g.whole);

  const lb = lookbookPrompt({ outfit: '粉色短袖T恤搭配白色阔腿裤', garment: false, shots: 2, styleText: '发型：黑长卷发' });
  assert.match(lb, /图3、图4是同一套穿搭的视频截图，只取人身上的衣服/);
  assert.match(lb, /图3、图4里的人、背景和叠在画面上的文字都不采用/);
  assert.match(lb, /她穿着图3、图4里的这套衣服（粉色短袖T恤搭配白色阔腿裤）/);

  const st = PROMPTS.outfitStyling.build({ title: 't', looks: [{ lookId: 1, role: '变装前', time: '0~4', original: '粉T白裤', outfit: '粉T白裤', keep: true }, { lookId: 2, role: '主推', time: '4~5', original: '裙子', outfit: '旗袍' }], firstChange: 4 });
  assert.match(st.system, /「变装前」那套不换衣服，人物就是附图里的样子/); assert.doesNotMatch(st.system, /日常风格/);
  assert.match(st.user, /原视频穿：粉T白裤）→ 不换，和原视频穿得一样\n.*→ 换成：旗袍/);
});

test('BEFORE-3 分段做的变装也一样：提示词、分段要求、自动检查都按「和原片一样」', () => {
  const eng = { refLabel: (i) => `@图片${i + 1}`, videoLabel: '@视频1', editOpen: '编辑' };
  const base = { engine: eng, person: { mode: 'none' }, relay: null };
  const all = buildPrompt({ ...base, products: [], productName: '', lookPlan: [{ start: 0, end: 4, name: '', productIdx: null, before: true }] });
  assert.match(all, /变装前的状态，还没换衣服：人物穿的就是@视频1里原来那套衣服，款式、颜色和搭配都和@视频1一样/); assert.doesNotMatch(all, /近似款/);
  const mix = buildPrompt({ ...base, products: [{ productIdx: 0 }], productName: '旗袍', lookPlan: [{ start: 0, end: 2, name: '', productIdx: null, before: true }, { start: 2, end: 4, name: '旗袍', productIdx: 0 }] });
  assert.match(mix, /0~2秒：变装前，人物穿的就是@视频1里原来那套衣服/); assert.match(mix, /2~4秒：人物穿@图片1中的旗袍/);
  const qc = PROMPTS.qc.build({ productName: '', hasPerson: false, hasProduct: false, noProduct: true, before: true });
  assert.match(qc.system, /人物穿的就是原视频那套衣服/); assert.doesNotMatch(qc.system, /不应出现原视频的那件衣服/);
  const sc = PROMPTS.segmentContract.build({ productName: '旗袍', segments: [{ index: 0, start: 0, end: 4, duration: 4, shots: [], looks: [{ start: 0, end: 4, original: '粉T', product: null, before: true }] }] });
  assert.match(sc.user, /原片穿「粉T」→ 不换，变装前穿的就是原片这一套/);
});

test('BEFORE-4 真跑：开头那套的定妆照用原片截图当衣服图，不穿客户的衣服；第 1 件从第一次转场开始穿', { skip: !process.env.FFMPEG_PATH }, async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-bf-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { synthImage, synthVideo, ffmpeg } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-bfsrc-'));
  db.run('INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,settings,created_at) VALUES(?,?,?,?,?,?,?,?,?)', 'acc_t', 't@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), '{}', T);
  await S.putFile('acc/acc_t/p.jpg', await synthImage(join(dir, 'p.jpg'), { color: 'red', width: 120, height: 160 }));
  for (const i of [1, 2, 3]) {
    db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', `ast_${i}`, 'acc_t', 'product', `衣服${i}`, 'acc/acc_t/p.jpg', 'image/jpeg', T);
    db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', `prd_${i}`, 'acc_t', `衣服${i}`, '', '', JSON.stringify([`ast_${i}`]), T, T);
  }
  const durs = [2.4, 0.8, 0.8, 0.8];
  await S.putFile('acc/acc_t/proj/prj_t/src.mp4', await synthVideo(join(dir, 'src.mp4'), { scenes: durs.map((dur, i) => ({ dur, color: ['blue', 'white', 'black', 'gray'][i] })), width: 180, height: 320, audio: 'none' }));
  const cuts = [0, 2.4, 3.2, 4, 4.8];
  const sb = { source: { durationSec: 4.8, width: 180, height: 320, storageKey: 'acc/acc_t/proj/prj_t/src.mp4' }, looks: markBefore(looksOf(cuts), { outfit: true }), outfitWhole: true, shots: [], texts: [], analysis: {} };
  db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,storyboard,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', 'prj_t', 'acc_t', 't', '服饰鞋包', '自然流', '', 'douyin', 'make', 0, '{}', 'making', JSON.stringify(sb), T, T);
  const brief = (n) => S.applyBrief('prj_t', Array.from({ length: n }, (_, i) => `@[衣服${i + 1}](product:prd_${i + 1})`).join(' '));
  const wear = (m) => Object.values(m.items).map((x) => x.productId || x.kind);
  brief(3);
  assert.deepEqual(wear(S.autoMapLooks('prj_t')), ['plain', 'prd_1', 'prd_2', 'prd_3']);
  // 选得比能换的还多：开头那套也不拿去穿客户的
  db.run("INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES('prd_4','acc_t','衣服4','','','[\"ast_1\"]',?,?)", T, T);
  brief(4);
  assert.deepEqual(wear(S.autoMapLooks('prj_t')), ['plain', 'prd_1', 'prd_2', 'prd_3']);

  const { stylingHandler, wholeOutfitRequest } = await import('../src/pipeline/outfit-whole.js');
  const { makeContext } = await import('../src/queue/index.js');
  const edit = S.providers.image.edit; const got = [];
  const rgb = async (f) => { const o = `${f}.rgb`; await ffmpeg(['-i', f, '-vf', 'scale=1:1', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', o]); return [...readFileSync(o)]; };
  S.providers.image.edit = async (o) => { got.push({ prompt: o.prompt, wear: await Promise.all(o.localFiles.slice(2).map(rgb)) }); return edit(o); };
  const job = queue.enqueue({ type: 'styling', accountId: 'acc_t', projectId: 'prj_t', payload: { projectId: 'prj_t' } });
  await stylingHandler(S).run(makeContext(queue, job));
  const p = S.project('prj_t');
  assert.deepEqual(p.styling.looks.map((x) => [x.imageStatus, x.kind, x.outfit]), [['ready', 'plain', '第1套'], ['ready', 'product', '衣服1'], ['ready', 'product', '衣服2'], ['ready', 'product', '衣服3']]);
  const first = got.filter((x) => /视频截图/.test(x.prompt));
  assert.equal(first.length, 1); assert.equal(first[0].wear.length, 2, '开头那套截两张');
  assert.ok(first[0].wear.every(([r, , b]) => b > 150 && r < 80), `截的是原片开头那套（蓝），不是后面的、也不是客户的（红）：${JSON.stringify(first[0].wear)}`);
  assert.ok(got.filter((x) => x !== first[0]).every((x) => x.wear.length === 1 && x.wear[0][0] > 150), '后面几套用客户的衣服图');
  const req = await wholeOutfitRequest(S, p, { duration: 4.8 });
  assert.equal(req.images.length, 4);
  assert.match(req.prompt, /0\.00~2\.40秒：人物是@图片1的样子，这时还没换装/); assert.match(req.prompt, /2\.40~3\.20秒变成@图片2的样子（衣服1）/);
  const { projectView } = await import('../src/routes/index.js');
  const v = await projectView(S, 'prj_t');
  assert.deepEqual([v.looks.need, v.looks.have, v.looks.items[0].binding.kind, v.styling.looks[0].label], [3, 4, 'plain', '变装前 · 和原视频一样']);
  await app.close();
});
