// 2026-12-18 卡点变装整条一次生成（D94）：判定 → 造型方案 + 定妆照 → 客户确认 → 整条生成 → 转 30 帧。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isBeatOutfit, appearances, wholeOutfitPrompt, lookbookPrompt, styleTextOf } from '../src/pipeline/outfit-whole.js';

const T = Date.now();
// 12-18 那条：变装前 0~4.16 秒 + 8 套各约 0.5 秒
const beatLooks = () => {
  const cuts = [0, 4.16, 4.68, 5.2, 5.72, 6.24, 6.76, 7.29, 7.8, 8.85];
  return { detected: true, kind: '卡点变装', items: cuts.slice(0, -1).map((a, i) => ({ id: i + 1, role: i === 0 ? '变装前' : '搭配展示', desc: `原片第 ${i + 1} 套`, ranges: [[a, cuts[i + 1]]], seconds: cuts[i + 1] - a })),
    runs: cuts.slice(0, -1).map((a, i) => ({ look: i + 1, start: a, end: cuts[i + 1], approx: i > 0 })),
    changes: cuts.slice(1, -1).map((at, i) => ({ at, from: i + 1, to: i + 2, approx: true })) };
};

test('WHOLE-1：判定卡点变装——套数多或每套很短才整条生成；超过 45 秒、没认出换装、关掉开关都不走', () => {
  assert.equal(isBeatOutfit(beatLooks(), 8.85), true);
  const two = { detected: true, items: [{ id: 1, role: '主推', seconds: 8 }, { id: 2, role: '主推', seconds: 8 }] };
  assert.equal(isBeatOutfit(two, 16), false, '两套各 8 秒：照旧分段');
  assert.equal(isBeatOutfit(beatLooks(), 50), false, '万相一次最长 45 秒');
  assert.equal(isBeatOutfit({ detected: false }, 8), false);
  assert.equal(isBeatOutfit(beatLooks(), 8.85, { enabled: false }), false);
  const apps = appearances(beatLooks());
  assert.equal(apps.length, 9); assert.deepEqual(apps.map((a) => a.lookId), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('WHOLE-2：视频提示词——只换开头动作 / 衣服妆造 / 背景细节，其余逐帧照原片；每次转场按顺序换成下一张定妆照', () => {
  const apps = appearances(beatLooks()).map((a, i) => ({ ...a, idx: i }));
  const names = ['白T恤牛仔裤', '黑色盘扣短外套', '红色刺绣中式外套', '素缎盘扣旗袍', '黑色镶边旗袍', '红色夹克牛仔裤', '白色中山装', '灰色西装', '蝴蝶刺绣旗袍'];
  const t = wholeOutfitPrompt({ scene: '墙面换成浅暖灰色，地面换成浅木纹地砖', opening: '0.0秒侧身站在门口……', apps, names, total: 8.85 });
  assert.match(t, /除了下面写明要换的三处（开头动作、人物的衣服和妆造、背景的细节），其他全部与@视频1逐帧一致/);
  assert.match(t, /空间结构和所有物体的位置、大小、形状与@视频1完全相同，整体明暗和色调也和@视频1一样，只做这几处小改动：墙面换成浅暖灰色/);
  assert.match(t, /0\.00~4\.16秒：人物是@图片1的样子；机位、景别与@视频1一样，只把人物的动作换成：0\.0秒侧身/);
  assert.doesNotMatch(wholeOutfitPrompt({ scene: 'x', opening: '站定。', apps, names, total: 8.85 }), /。。/, '开头动作末尾的句号不重复');
  assert.match(t, /第1次转场（@视频1第4\.16秒那一次）→ 4\.16~4\.68秒变成@图片2的样子（黑色盘扣短外套）/);
  assert.match(t, /第8次转场（@视频1第7\.80秒那一次）→ 7\.80~8\.85秒变成@图片9的样子（蝴蝶刺绣旗袍）/);
  // 转场特效照@视频1做、一次不能少（12-19：线上那条后 3 次变成了硬切）；不替模型描述特效
  assert.match(t, /@视频1里一共有 8 次转场，每一次的转场特效都照@视频1在同一时刻的那一次来做/);
  assert.match(t, /8 次一次都不能少，最后几次也和前面一样完整，不能变成直接硬切/);
  assert.doesNotMatch(t, /运动模糊|甩动|甩进/, '不写死具体特效');
  // 走位对到@视频1（12-19：人原地踏步、转场出现两个清楚的人并排）
  assert.match(t, /动作结束时（4\.16秒）人物在画面中的位置、大小、和镜头的距离都和@视频1第4\.16秒那一帧完全一样/);
  assert.match(t, /4\.16秒之后人物沿@视频1的走位路线一直往前走，每一时刻在画面中的位置、大小、和镜头的距离都和@视频1同一时刻一样.*不能原地踏步，到8\.85秒时和@视频1最后一帧一样/);
  assert.match(t, /转场时画面里不能出现两个清楚的人并排站着/);
  assert.match(t, /图里的站姿、角度、人物大小和背景都不采用/);
  assert.match(t, /按顺序、不重复、不跳过/);

  // 定妆照：两张头肩照定长相、衣服图只取衣服、影棚背景
  const lb = lookbookPrompt({ outfit: '黑色镶边旗袍', garment: true, styleText: styleTextOf({ hair: '低挽发', makeup: '酒红唇', accessories: '黑色发箍', shoes: '黑色绣花鞋' }) });
  assert.match(lb, /图1、图2是同一位模特本人/); assert.match(lb, /图3里的人不采用/); assert.match(lb, /纯浅灰色影棚背景/);
  assert.match(lb, /造型：发型：低挽发；妆容：酒红唇；发饰和首饰：黑色发箍；鞋子：黑色绣花鞋/);
  assert.doesNotMatch(lookbookPrompt({ outfit: '白T恤牛仔裤', garment: false, styleText: '' }), /图3/);
});

test('WHOLE-3：真 ffmpeg：整条生成的视频合成时原样保留——帧率不变、帧数不变、不插帧不变速', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { cutSegment, fitClip, ffmpeg, probe } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-sm-'));
  try {
    const src = join(dir, 'in.mp4');
    // 模型出片：24 帧、3.2 秒；原片这一段 3.0 秒
    await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=24:duration=3.2', '-pix_fmt', 'yuv420p', src]);
    const fps = Math.round((await probe(src)).fps);
    const cut = await cutSegment(src, 0, 3.0, join(dir, 'cut.mp4'), { audio: false });
    const r = await fitClip(cut, join(dir, 'n.mp4'), { width: 720, height: 1280, fps, duration: 3.0, interp: 'none', maxStretch: 0 });
    const info = await probe(r.out);
    assert.equal(fps, 24); assert.equal(Math.round(info.fps), 24, '按模型自己的帧率出片');
    assert.equal(r.factor, 1, '不变速'); assert.equal(r.interpolated, null, '不插帧');
    assert.ok(Math.abs(info.duration - 3.0) < 0.05, `剪到原片长度 ${info.duration}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('WHOLE-4：造型方案 → 每套一张定妆照；改了造型文字重出这一张；都出好才能确认，确认后接着做', { skip: !process.env.FFMPEG_PATH }, async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-whole-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue, auth } = app.ctx;
  const { ffmpeg, synthImage } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-whole-src-'));
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_w', 'w@example.com', '店', 'x', 'merchant', 1e7, JSON.stringify(['服饰鞋包']), T);
  const src = join(dir, 'src.mp4');
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=360x640:rate=30:duration=4', '-pix_fmt', 'yuv420p', src]);
  await S.putFile('acc/acc_w/proj/prj_w/source.mp4', src);
  const cuts = [0, 2, 2.5, 3, 3.5, 4];
  const looks = { detected: true, kind: '卡点变装', items: cuts.slice(0, -1).map((a, i) => ({ id: i + 1, role: i === 0 ? '变装前' : '搭配展示', desc: `原片第 ${i + 1} 套`, ranges: [[a, cuts[i + 1]]], seconds: cuts[i + 1] - a })) };
  const items = { 1: { kind: 'plain' } };
  for (const i of [2, 3, 4, 5]) {
    const f = await synthImage(join(dir, `p${i}.jpg`), { color: ['red', 'black', 'white', 'blue'][i - 2], width: 120, height: 160 });
    await S.putFile(`acc/acc_w/assets/p${i}.jpg`, f);
    db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', `ast_p${i}`, 'acc_w', 'product', `衣服${i}`, `acc/acc_w/assets/p${i}.jpg`, 'image/jpeg', T);
    db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', `prd_${i}`, 'acc_w', `衣服${i}`, '', '', JSON.stringify([`ast_p${i}`]), T, T);
    items[i] = { kind: 'product', productId: `prd_${i}` };
  }
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,look_map,storyboard,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_w', 'acc_w', 'w', '服饰鞋包', '自然流', '', 'douyin', 'make', 0, '{}', 'making', JSON.stringify({ items, source: 'customer', confirmedAt: T }),
    JSON.stringify({ source: { durationSec: 4, width: 360, height: 640, storageKey: 'acc/acc_w/proj/prj_w/source.mp4' }, looks, outfitWhole: true, shots: [], texts: [], analysis: {} }), T, T);
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'seg_w', 'prj_w', 0, 0, 4, 4, 'pending', '[]', 'acc/acc_w/proj/prj_w/source.mp4', 1, T);

  const { makeContext, YieldSignal, WaitSignal } = await import('../src/queue/index.js');
  const { stylingHandler, wholeOutfitRequest } = await import('../src/pipeline/outfit-whole.js');
  const runStyling = async () => {
    const job = queue.enqueue({ type: 'styling', accountId: 'acc_w', projectId: 'prj_w', payload: { projectId: 'prj_w' } });
    for (let i = 0; i < 40; i++) {
      try { return await stylingHandler(S).run(makeContext(queue, queue.get(job.id))); }
      catch (e) { if (!(e instanceof YieldSignal)) throw e; await new Promise((r) => setTimeout(r, 100)); }
    }
  };
  await runStyling();
  let p = S.project('prj_w');
  assert.equal(p.styling.looks.length, 5);
  assert.ok(p.styling.looks.every((x) => x.imageStatus === 'ready' && x.imageKey), JSON.stringify(p.styling.looks.map((x) => x.imageStatus)));
  assert.ok(p.styling.scene && p.styling.opening, '有背景改动和开头动作');
  assert.match(p.styling.looks[1].styleText, /发型：/);
  assert.ok(!p.settings.needStyling, '出好不停下来等确认（D102，由调度任务直接往下做）');
  assert.ok(db.all("SELECT * FROM cost_ledger WHERE project_id='prj_w' AND kind='image'").length >= 5, '定妆照每张记一笔');

  const cookie = { cookie: `lj_session=${auth.createSession('acc_w')}` };
  const view = JSON.parse((await app.inject({ method: 'GET', url: '/api/projects/prj_w', headers: cookie })).body).project.styling;
  assert.equal(view.waiting, false); assert.equal(view.looks.length, 5); assert.ok(view.looks.every((x) => x.imageUrl));
  // 改第 3 套的造型文字 → 这张变成等着出；没出好不能确认
  let r = await app.inject({ method: 'POST', url: '/api/projects/prj_w/styling/looks/3', headers: cookie, payload: { styleText: '发型：高马尾\n妆容：红唇\n发饰和首饰：无\n鞋子：黑靴' } });
  assert.equal(r.statusCode, 200);
  p = S.project('prj_w');
  assert.equal(p.styling.looks[2].imageStatus, 'pending'); assert.match(p.styling.looks[2].styleText, /高马尾/);
  r = await app.inject({ method: 'POST', url: '/api/projects/prj_w/styling/confirm', headers: cookie, payload: {} });
  assert.equal(r.statusCode, 400, '还有没出好的不能确认');
  await runStyling();
  p = S.project('prj_w');
  assert.equal(p.styling.looks[2].imageStatus, 'ready'); assert.equal(p.styling.looks[2].version, 2);
  assert.match(p.styling.looks[2].prompt, /高马尾/, '重出用的是改过的文字');
  // 改背景 / 开头动作文字
  r = await app.inject({ method: 'PUT', url: '/api/projects/prj_w/styling', headers: cookie, payload: { opening: '0.0秒背对镜头，2秒转身' } });
  assert.equal(S.project('prj_w').styling.opening, '0.0秒背对镜头，2秒转身');
  r = await app.inject({ method: 'POST', url: '/api/projects/prj_w/styling/confirm', headers: cookie, payload: {} });
  assert.equal(r.statusCode, 200);
  p = S.project('prj_w');
  assert.ok(p.styling.confirmedAt); assert.equal(p.settings.needStyling, false);
  // 整条生成的请求：5 张定妆照按出场顺序，提示词用改过的开头动作
  const { segRow } = await import('../src/pipeline/render.js');
  const req = await wholeOutfitRequest(S, p, segRow(S, 'seg_w'));
  assert.equal(req.images.length, 5);
  assert.match(req.prompt, /只把人物的动作换成：0\.0秒背对镜头，2秒转身/);
  assert.match(req.prompt, /第4次转场（@视频1第3\.50秒那一次）→ 3\.50~4\.00秒变成@图片5的样子（衣服5）/);
  void WaitSignal;
  await app.close();
});

test('WHOLE-5：换装点对齐到原片真实的转场帧（看图认的中点偏早 0.1~0.3 秒）', async () => {
  const { snapLooksToCuts } = await import('@lj/shared');
  const L = beatLooks();
  const real = [4.267, 4.8, 5.367, 5.867, 6.4, 7.0, 7.533, 8.067];
  const { looks, snapped } = snapLooksToCuts(L, [1.2, ...real]); // 1.2 秒那处不是换装（离得太远不配）
  assert.equal(snapped, 8);
  assert.deepEqual(looks.changes.map((c) => c.at), real);
  const apps = appearances(looks);
  assert.deepEqual(apps.map((a) => a.start), [0, ...real], '每一次出场的开始 = 原片转场帧');
  assert.equal(apps[0].end, 4.267); assert.equal(apps[8].end, 8.85);
  assert.ok(looks.items.every((x) => !x.approx));
  // 偏得太远（> 0.35 秒）的不动
  const far = snapLooksToCuts(L, [4.9]);
  assert.equal(far.snapped, 1); assert.equal(far.looks.changes[0].at, 4.16, '4.9 只配给最近的 4.68');
  assert.equal(far.looks.changes[1].at, 4.9);
});

test('WHOLE-6：真 ffmpeg：量出转场帧，分得出甩动转场和硬切', { skip: !process.env.FFMPEG_PATH }, async () => {
  const { detectCuts, ffmpeg } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-cut-'));
  try {
    const src = join(dir, 'in.mp4');
    // 30 帧：灰色 1 秒 → 白色 1 秒 → 黑色 1 秒（两次硬切，在 1.0 和 2.0 秒）
    await ffmpeg(['-f', 'lavfi', '-i', 'color=c=gray:size=180x320:rate=30:duration=1', '-f', 'lavfi', '-i', 'color=c=white:size=180x320:rate=30:duration=1', '-f', 'lavfi', '-i', 'color=c=black:size=180x320:rate=30:duration=1', '-filter_complex', '[0][1][2]concat=n=3:v=1[v]', '-map', '[v]', '-pix_fmt', 'yuv420p', src]);
    const r = await detectCuts(src, { out: join(dir, 'c.gray') });
    assert.deepEqual(r.cuts.map((c) => Math.round(c.t * 10) / 10), [1, 2]);
    assert.ok(r.cuts.every((c) => !c.swipe), '纯硬切没有甩动');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
