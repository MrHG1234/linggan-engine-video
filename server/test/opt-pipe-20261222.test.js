// 2026-12-22 看原视频流水线优化（opt-pipe）：
//   A4 detectLooks 抽帧并行（顺序不变，错误语义不变）
//   B2 风格锚复用逐镜头看图的帧 dataURL 缓存 + 短视频自适应抽 3 帧（保留 styleFrames 配置）
//   B1 长镜头自适应补帧（planShotExtraFrames / normalizeTextFrames，短镜头不变）
//   A3 文字出现时间同镜头合批一次解码（groupTextRegions / batchRegionSampleArgs），失败退回逐条
//   A7 取消闸门（makeAbortGate / isTerminalError）+ 切段逐段检查点（cut:...）
// 全部不依赖真实 ffmpeg / 网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const analyzeSrc = () => readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'analyze.js'), 'utf8');

test('OPT-A4-1 detectLooks 抽帧并行：限并发 mapLimit、唯一文件名、按 frames 顺序回填、等全部结束再抛第一个错', () => {
  const src = analyzeSrc();
  const fn = src.indexOf('export async function detectLooks');
  assert.ok(fn > 0, '找得到 detectLooks');
  const body = src.slice(fn, src.indexOf('export async function snapLooks', fn));
  assert.doesNotMatch(body, /for \(const \[i, f\] of frames\.entries\(\)\)/, '去掉了逐帧串行的 for + await');
  assert.match(body, /const lookLimit = Math\.max\(1, Math\.min\(6, Number\(S\.cfg\.vision\?\.looksConcurrency\) \|\| 4\)\)/, '并发上限读配置，默认 4，夹 1~6');
  assert.match(body, /const got = await mapLimit\(frames, lookLimit, async \(f, i\) =>/, '用 mapLimit 并行抽帧');
  assert.match(body, /join\(dir, `look_\$\{i\}\.jpg`\)/, '每帧唯一文件名，并行不冲突');
  assert.match(body, /if \(frames\.some\(\(f\) => !f\.key\)\) src = srcFile \|\| await S\.localCopy\(sourceKey, dir\)/, '只在有需要抽帧的帧时才准备原片');
  assert.match(body, /catch \(e\) \{ return \{ error: e \}; \}/, '单帧错误先兜住，等其余帧结束');
  assert.match(body, /const bad = got\.find\(\(x\) => x\.error\);\s*if \(bad\) throw bad\.error;/, '全部结束后抛第一个错（顺序回填）');
  assert.match(body, /const images = got\.map\(\(x\) => x\.image\);/, 'images 按 frames 原顺序取出，label 跟着帧走');
  assert.ok(body.indexOf('f.file = await extractFrame') < body.indexOf('const bad = got.find'), 'f.file 在并发任务里写回，后面 thumbKey 依赖 frames[].file 仍成立');
  assert.match(body, /if \(e\?\.code === ERR\.INSUFFICIENT_CREDITS \|\| e\?\.code === ERR\.CREDIT_CAP \|\| e\?\.code === ERR\.CANCELLED\) throw e;/, '余额不足 / 超上限 / 取消照常往外抛');
});

test('OPT-A4-2 detectLooks 行为：图按 frames 顺序送给 AI（即使下载耗时倒序），label 对应；失败按 detected:false 退回，余额不足照常抛', async () => {
  const { detectLooks } = await import('../src/pipeline/analyze.js');
  const shots = [0, 1].map((i) => ({
    index: i, start: i * 3, end: i * 3 + 3, duration: 3,
    keyframes: { first: `k${i}f`, mid: `k${i}m`, last: `k${i}l` },
    vision: { faceVisible: true, outfit: `outfit${i}`, outfitChangeInShot: true },
  }));
  let sent = null;
  const made = [];
  const S = {
    cfg: { vision: { looks: true, looksMaxFrames: 32, looksMinConfidence: 0.6 } },
    tmpDir: (p) => { made.push(p); return `tmp/${p}`; },
    rmTmp: () => {},
    dataUrlOfKey: async (key) => {
      // 越靠前的帧越慢：验证并行后输出仍按 frames 顺序
      const idx = Number(key[1]);
      await new Promise((r) => setTimeout(r, (6 - idx) * 3));
      if (key === 'k0f') throw new Error('坏帧');
      return `url-${key}`;
    },
    llm: async (ctx, promptId, params, opts) => {
      sent = opts.images;
      return { isOutfitChange: true, kind: '卡点变装', confidence: 0.9, looks: [{ id: 1, desc: '红衣', role: '变装前' }, { id: 2, desc: '白衣', role: '主推' }], frames: params.labels.map((l, i) => ({ label: l, look: i < params.labels.length / 2 ? 1 : 2 })), unsure: [] };
    },
  };
  const ctx = { warn: () => {}, log: () => {}, checkCancel: () => {} };
  const item = { title: '穿搭变装' };
  // 1) 有一帧失败 → detected:false，且等其余帧都结束后才返回（不抛）
  const bad = await detectLooks(S, ctx, { item, manifestItem: {}, shots, industry: '', sourceKey: null, duration: 6, prefix: 'p' });
  assert.equal(bad.detected, false);
  assert.equal(bad.reason, '看穿搭出错');
  assert.match(bad.error, /坏帧/);
  // 2) 正常：url 与 label 同序（first/mid/last 按帧时间）
  S.dataUrlOfKey = async (key) => { await new Promise((r) => setTimeout(r, (6 - Number(key[1])) * 3)); return `url-${key}`; };
  const ok = await detectLooks(S, ctx, { item, manifestItem: {}, shots, industry: '', sourceKey: null, duration: 6, prefix: 'p' });
  assert.equal(ok.detected, true, '能认出两套衣服');
  assert.ok(sent && sent.length > 0, 'AI 收到了图');
  const urls = sent.map((x) => x.url);
  assert.deepEqual([...urls].sort(), urls.slice().sort(), '自检排序');
  assert.ok(urls.every((u) => /^url-k\d[flm]$/.test(u)), '都是本批帧的 url');
  // pickLookFrames 每个镜头按 t 升序：k0f < k0m < k0l < k1f < k1m < k1l → 送出去的顺序必须一致（不因耗时倒序而乱）
  assert.deepEqual(urls.map((u) => u.slice(4)), ['k0f', 'k0m', 'k0l', 'k1f', 'k1m', 'k1l'], '并行后仍与 frames 顺序一致');
  assert.deepEqual(sent.map((x) => x.label), ['#0 0.2s', '#0 1.5s', '#0 2.8s', '#1 3.2s', '#1 4.5s', '#1 5.8s'], 'label 与图一一对应');
  // 3) 余额不足照常往外抛
  const boom = Object.assign(new Error('余额不足'), { code: 'INSUFFICIENT_CREDITS' });
  S.llm = async () => { throw boom; };
  await assert.rejects(() => detectLooks(S, ctx, { item, manifestItem: {}, shots, industry: '', sourceKey: null, duration: 6, prefix: 'p' }), (e) => e === boom, 'INSUFFICIENT_CREDITS 不被吞');
});

test('OPT-B2-1 风格锚：复用逐镜头看图缓存的帧 dataURL；短视频（≤6 秒）自适应 3 帧；styleFrames 仍可配', () => {
  const src = analyzeSrc();
  assert.match(src, /const frameUrl = \(S, cache, key, dir, maxEdge = 1280\) =>|function frameUrl\(S, cache, key, dir, maxEdge = 1280\)/, '有复用缓存的取帧函数');
  const styleAt = src.indexOf("const styleData = onceStep(ctx, 'style'");
  const styleBody = src.slice(styleAt, src.indexOf('const looks0 = looksEarly', styleAt));
  assert.match(styleBody, /for \(const k of \['mid', 'first', 'last'\]\) if \(kf\[k\] && frameCache\.has\(kf\[k\]\)\) return kf\[k\];/, '优先选已经在缓存里的帧（省一次下载/缩放）');
  assert.match(styleBody, /const want = Math\.max\(3, Math\.min\(10, S\.cfg\.vision\.styleFrames \|\| 6\)\);/, '仍然读 cfg.vision.styleFrames（默认 6，夹 3~10）');
  assert.match(styleBody, /const effWant = meta\.duration <= 6 \? Math\.min\(want, 3\) : want;/, '≤6 秒的短片抽 3 帧；更长的不减');
  assert.match(styleBody, /await frameUrl\(S, frameCache, x\.key, dir\)/, '风格锚图片走复用缓存');
  const shotAt = src.indexOf('const shots = await mapLimit');
  const shotBody = src.slice(shotAt, src.indexOf('const frameCache', shotAt) > shotAt ? src.indexOf('const frameCache', shotAt) : shotAt + 4000);
  assert.match(shotBody, /frameUrl\(S, frameCache, sh\.keyframes\[k\], dir\)/, '逐镜头看图把帧放进同一个缓存');
});

test('OPT-B2-2 makeFrameCache：同一 (key,maxEdge) 并发只取一次；失败不缓存；不同 maxEdge 互不串', async () => {
  const { makeFrameCache } = await import('../src/pipeline/analyze.js');
  const cache = makeFrameCache();
  let calls = 0;
  const load = (key, maxEdge = 1280) => cache.load(key, maxEdge, async () => {
    calls++;
    await new Promise((r) => setTimeout(r, 5));
    if (key === 'bad') throw new Error('下载失败');
    return `url:${maxEdge}:${key}`;
  });
  assert.equal(cache.has('a.jpg'), false, '没放过之前 has 为 false');
  const [a, b, c] = await Promise.all([load('a.jpg'), load('a.jpg'), load('a.jpg')]);
  assert.equal(calls, 1, '同一个 key 并发只取一次');
  assert.equal(a, 'url:1280:a.jpg');
  assert.equal(b, a); assert.equal(c, a);
  assert.equal(cache.has('a.jpg'), true, '取到后 has 为 true');
  assert.equal(await load('a.jpg'), a, '再次调用直接命中，不再自己传的 fn');
  assert.equal(calls, 1);
  const small = await load('a.jpg', 384);
  assert.equal(small, 'url:384:a.jpg', '不同 maxEdge 各自缓存');
  assert.equal(calls, 2);
  await assert.rejects(() => load('bad'), /下载失败/);
  await assert.rejects(() => load('bad'), /下载失败/);
  assert.equal(calls, 4, '失败的不缓存，下次还重试');
  assert.equal(cache.has('bad'), false);
});

test('OPT-B1-1 planShotExtraFrames：短镜头不补帧；长镜头按空隙均匀补（上限 maxExtra），只送 1 张 / 非 auto 模式不补', async () => {
  const { planShotExtraFrames, frameLabel } = await import('../src/pipeline/analyze.js');
  const mk = (start, end) => ({ start, end, duration: end - start });
  // 短镜头：行为不变
  assert.deepEqual(planShotExtraFrames(mk(0, 3), ['first', 'mid', 'last'], { longShotSec: 4 }), [], '≤4 秒不补');
  assert.deepEqual(planShotExtraFrames(mk(0, 4), ['first', 'mid', 'last'], { longShotSec: 4 }), [], '恰好 4 秒不补（超过才补）');
  // 长镜头、三帧：两个 0.5 间隔各补 1 帧 → 0.25 和 0.75
  assert.deepEqual(planShotExtraFrames(mk(0, 10), ['first', 'mid', 'last'], { longShotSec: 4, maxExtra: 2 }), [{ key: 'extra1', t: 2.5 }, { key: 'extra2', t: 7.5 }]);
  // 只补 1 帧：落在第一个最宽间隔的中点（0.25）
  assert.deepEqual(planShotExtraFrames(mk(0, 10), ['first', 'mid', 'last'], { longShotSec: 4, maxExtra: 1 }), [{ key: 'extra1', t: 2.5 }]);
  // 只送首尾：一个 1.0 间隔，补 2 帧 → 1/3、2/3
  const two = planShotExtraFrames(mk(10, 20), ['first', 'last'], { longShotSec: 4, maxExtra: 2 });
  assert.deepEqual(two.map((x) => x.t), [13.333, 16.667], '均匀三等分');
  assert.deepEqual(two.map((x) => x.key), ['extra1', 'extra2']);
  // 上限夹到 4；maxExtra=0 不补
  assert.equal(planShotExtraFrames(mk(0, 100), ['first', 'mid', 'last'], { longShotSec: 4, maxExtra: 99 }).length, 4, '最多 4 帧');
  assert.deepEqual(planShotExtraFrames(mk(0, 100), ['first', 'mid', 'last'], { longShotSec: 4, maxExtra: 0 }), []);
  // 只送 1 张（用户显式 SHOT_VISION_FRAMES=1）：尊重配置不补
  assert.deepEqual(planShotExtraFrames(mk(0, 100), ['mid'], { longShotSec: 4 }), []);
  // 补帧时间都在镜头内、不和已有帧重合，且升序
  const long = planShotExtraFrames(mk(0, 30), ['first', 'mid', 'last'], { longShotSec: 4, maxExtra: 2 });
  assert.ok(long.every((x) => x.t > 0 && x.t < 30), '在镜头范围内');
  assert.ok(long.every((x) => x.t !== 15 && x.t !== 0 && x.t !== 30), '不与首/中/尾重合');
  assert.ok(long[0].t < long[1].t, '按时间升序');
  // 标签：首/中/尾沿用原标签，补帧用 补帧(extraN)
  assert.equal(frameLabel('first'), '首帧(first)');
  assert.equal(frameLabel('mid'), '中间帧(mid)');
  assert.equal(frameLabel('last'), '尾帧(last)');
  assert.equal(frameLabel('extra1'), '补帧(extra1)');
  // 默认阈值：6 秒镜头（>4）会补，3 秒不补
  assert.equal(planShotExtraFrames(mk(0, 6), ['first', 'mid', 'last']).length, 2);
});

test('OPT-B1-2 normalizeTextFrames：模型把文字标到补帧上时就近归到 first/mid/last；原来合法的 frames 不变', async () => {
  const { normalizeTextFrames } = await import('../src/pipeline/analyze.js');
  const shot = { start: 0, end: 10 };
  const extras = [{ key: 'extra1', t: 4 }, { key: 'extra2', t: 8 }];
  const out = { texts: [
    { text: 'a', frames: ['extra1'] },            // 4s（0.4）→ 更近 mid(0.5→5s)
    { text: 'b', frames: ['extra2'] },            // 8s（0.8）→ 更近 last(10s)
    { text: 'c', frames: ['first', 'extra1'] },   // 保留 first，extra1 → mid
    { text: 'd', frames: ['补帧(extra2)'] },      // 带标签格式也能认
    { text: 'e', frames: ['mid', 'last'] },       // 合法输入原样
    { text: 'f' },                                // 没有 frames 不动
  ] };
  const r = normalizeTextFrames(out, extras, shot);
  assert.deepEqual(r.texts.map((t) => t.frames), [['mid'], ['last'], ['first', 'mid'], ['last'], ['mid', 'last'], undefined]);
  assert.equal(r.texts[0].text, 'a', '文字内容不丢');
  const same = { texts: [{ text: 'x', frames: ['first'] }] };
  assert.equal(normalizeTextFrames(same, [], shot), same, '没有补帧时原样返回');
});

test('OPT-B1-3 逐镜头看图源码：长镜头从原片补帧、frameLabels 与图同序、短镜头 / 显式 1·2 帧不补、frameCache 复用', () => {
  const src = analyzeSrc();
  const at = src.indexOf('const shots = await mapLimit');
  const body = src.slice(at, src.indexOf('ctx.log(`看完了', at));
  assert.match(body, /const autoFrames = !\['1', '2'\]\.includes\(String\(S\.cfg\.vision\.shotFrames \|\| 'auto'\)\);/, '显式 1/2 帧时不补帧');
  assert.match(body, /const extras = autoFrames \? planShotExtraFrames\(sh, framesSent, \{ longShotSec: S\.cfg\.vision\?\.longShotSec \?\? 4, maxExtra: S\.cfg\.vision\?\.longShotExtraFrames \?\? 2 \}\) : \[\];/, '长镜头自适应补帧，阈值/上限可配');
  assert.match(body, /extractFrame\(src, x\.t, join\(dir, `extra_\$\{j \+ 1\}\.jpg`\)\)/, '补帧从原片抽，唯一文件名并行安全');
  assert.match(body, /\.\.\.framesSent\.map\(\(k\) => \(\{ k, at: fracOf\(k\), load: \(\) => frameUrl\(S, frameCache, sh\.keyframes\[k\], dir\) \}\)\),/, '原有帧走复用缓存');
  assert.match(body, /\.\.\.extras\.map\(\(x\) => \(\{ k: x\.key, at: fracOf\(x\.key\), load: async \(\) => toDataUrl\(x\.file\) \}\)\),/, '补帧从抽出的文件转 dataURL');
  assert.match(body, /\.sort\(\(a, b\) => a\.at - b\.at \|\|/, '所有帧按时间排序后送');
  assert.match(body, /frameLabels: framesLoaded\.map\(\(x\) => x\.label\)/, 'frameLabels 与 images 同序同长（shotVision 提示词契约）');
  assert.match(body, /normalizeTextFrames\(out, extras, sh\)/, 'AI 输出先归位 frames 再落检查点');
  assert.match(body, /return \{ \.\.\.clean, framesSent: sentKeys \};/, '落库的 framesSent 是实际送出的帧');
});

test('OPT-A3-1 groupTextRegions：同镜头多条文字归一组；框相同的复用同一份采样，输出名唯一', async () => {
  const { groupTextRegions } = await import('../src/pipeline/analyze.js');
  const mk = (id, shotStart, box) => ({ id, shotStart, shotEnd: shotStart + 10, box, start: shotStart, end: shotStart + 10, refT: shotStart });
  const box = { x: 0.1, y: 0.05, w: 0.8, h: 0.1 };
  const list = [
    mk('t1_0', 0, box),
    mk('t1_1', 0, box),                          // 和 t1_0 同一个框
    mk('t1_2', 0, { x: 0.2, y: 0.5, w: 0.5, h: 0.08 }),
    mk('t2_0', 10, box),                          // 另一个镜头
  ];
  const groups = groupTextRegions(list, 'tmp');
  assert.equal(groups.length, 2, '按镜头（同一时间窗）分 2 组');
  assert.deepEqual(groups.map((g) => g.start), [0, 10]);
  assert.equal(groups[0].regions.length, 2, '同镜头 3 条文字合并成 2 个不同框');
  assert.deepEqual(groups[0].regions[0].ids, ['t1_0', 't1_1'], '同框的两条共用一份采样');
  assert.deepEqual(groups[0].regions[1].ids, ['t1_2']);
  assert.notEqual(groups[0].regions[0].out, groups[0].regions[1].out, '各区域输出文件不冲突');
  assert.match(groups[0].regions[0].out, /g1_r0\.raw$/);
});

test('OPT-A3-2 batchRegionSampleArgs：一次解码 + fps + split 多路 crop + rawvideo，各框参数与 regionSamples 同样放大并夹到 0~1', async () => {
  const { batchRegionSampleArgs } = await import('../src/pipeline/analyze.js');
  const regions = [
    { id: 'a', box: { x: -0.02, y: 0.04, w: 0.84, h: 0.12 }, out: 'tmp/a.raw' },
    { id: 'b', box: { x: 0.2, y: 0.5, w: 0.5, h: 0.08 }, out: 'tmp/b.raw' },
  ];
  const args = batchRegionSampleArgs('src.mp4', regions, { start: 2.5, end: 12.5, step: 0.5 });
  assert.deepEqual(args.slice(0, 6), ['-ss', '2.500', '-t', '10.000', '-i', 'src.mp4'], '时间窗与输入正确');
  assert.equal(args[args.indexOf('-filter_complex') + 1].split(';').length, 3, '主链 + 两路 crop 共 3 段 filter');
  const fc = args[args.indexOf('-filter_complex') + 1];
  assert.match(fc, /^\[0:v\]fps=2\.0000,split=2\[s0\]\[s1\]/, '一次解码 fps 取帧再 split 成两路');
  assert.match(fc, /\[s0\]crop=trunc\(iw\*0\.8400\/2\)\*2:trunc\(ih\*0\.1200\/2\)\*2:trunc\(iw\*0\.0000\):trunc\(ih\*0\.0400\),scale=48:16:flags=area,format=gray\[o0\]/, '框按 0~1 夹好（x 负数夹到 0）再 crop');
  assert.match(fc, /\[s1\]crop=trunc\(iw\*0\.5000\/2\)\*2:trunc\(ih\*0\.0800\/2\)\*2:trunc\(iw\*0\.2000\):trunc\(ih\*0\.5000\),scale=48:16:flags=area,format=gray\[o1\]/);
  const tail = args.slice(args.indexOf('-map'));
  assert.deepEqual(tail, ['-map', '[o0]', '-f', 'rawvideo', 'tmp/a.raw', '-map', '[o1]', '-f', 'rawvideo', 'tmp/b.raw'], '两路输出各自映射到 rawvideo 文件');
  assert.equal(args.filter((x, i) => x === '-i').length, 1, '只解一次输入');
  for (const a of args) assert.ok(!/\s-c:v|\s-vf\b/.test(a), '合批不用单路 -vf');
});

test('OPT-A3-3 measureTextSpans：仍用 mapLimit(list,3)，同镜头合批 + 合批失败逐条兜底 + 单条失败只跳过该条；取消照常抛', () => {
  const src = analyzeSrc();
  assert.match(src, /async function measureTextSpans[\s\S]{0,600}mapLimit\(list, 3, async/, '兼容 speed2 测试：mapLimit(list, 3, async)');
  const fn = src.indexOf('async function measureTextSpans');
  const body = src.slice(fn, src.indexOf('/** 一条文字区域采样的参数', fn));
  assert.match(body, /const samples = await sampleTextRegions\(src, list, dir, gate\);/, '先按镜头合批采样');
  assert.match(body, /const smp = hit\?\.smp \|\| await regionSamples\(src, textRegionOpt\(t, dir\)\);/, '没有合批结果的兜底逐条 regionSamples');
  assert.match(body, /if \(hit\?\.err\) throw hit\.err;/, '单条采样失败走原来的告警并跳过');
  const helper = src.slice(src.indexOf('async function sampleTextRegions'), src.indexOf('async function sampleTextRegions') + 1800);
  assert.match(helper, /if \(g\.regions\.length === 1\)[\s\S]{0,200}regionSamples\(src, optsOf\(g, r\)\)/, '只有一条时直接 regionSamples');
  assert.match(helper, /const got = await batchRegionSamples\(src,/, '同一镜头多条一次解码');
  assert.match(helper, /catch \(e\) \{[\s\S]{0,200}for \(const r of g\.regions\)[\s\S]{0,200}regionSamples\(src, optsOf\(g, r\)\)/, '合批失败退回逐条');
  assert.match(src, /samples\.set\(id, \{ err: e2 \}\)/, '逐条失败记录后只影响那一条');
});

test('OPT-A7-1 makeAbortGate：stop 后 check 抛 CANCELLED；ctx.checkCancel 抛错时置位并原样抛；isTerminalError 口径', async () => {
  const { makeAbortGate, isTerminalError } = await import('../src/pipeline/analyze.js');
  const gate = makeAbortGate({ checkCancel: () => {} });
  assert.equal(gate.isAborted(), false);
  gate.check();
  gate.stop('测试');
  assert.equal(gate.isAborted(), true);
  assert.throws(() => gate.check(), (e) => e.code === 'CANCELLED', '已置位后 check 抛 CancelledError');
  // ctx.checkCancel 抛（用户取消）：闸门被置位，原错误原样抛出
  const cancel = Object.assign(new Error('任务已取消'), { code: 'CANCELLED' });
  const g2 = makeAbortGate({ checkCancel: () => { throw cancel; } });
  assert.throws(() => g2.check(), (e) => e === cancel);
  assert.equal(g2.isAborted(), true, 'ctx 取消同步置位闸门，后台任务也能看到');
  // 终态错误：不会自动重试的才掐后台；可重试的普通错不掐（保留 onceStep 复用）
  for (const code of ['CANCELLED', 'INSUFFICIENT_CREDITS', 'CREDIT_CAP', 'BAD_INPUT', 'PROVIDER_CONFIG', 'PROVIDER_REJECT', 'CONTENT_BLOCKED']) {
    assert.equal(isTerminalError({ code }), true, `${code} 是终态`);
  }
  assert.equal(isTerminalError({ message: 'x', nonRetryable: true }), true, '标了 nonRetryable 的算终态');
  assert.equal(isTerminalError(new Error('socket hang up')), false, '普通网络错可重试，不掐后台');
  assert.equal(isTerminalError({ code: 'PROVIDER_ERROR' }), false);
  assert.equal(isTerminalError(null), false);
});

test('OPT-A7-2 取消接线：analyzeHandler 建闸门并在终态失败时置位；主链路循环与后台任务开始下一项前检查', () => {
  const src = analyzeSrc();
  const handler = src.slice(src.indexOf('export function analyzeHandler'), src.indexOf('async function runAnalyze'));
  assert.match(handler, /const gate = makeAbortGate\(ctx\);/, '每次运行建任务级闸门');
  assert.match(handler, /catch \(e\) \{\s*if \(isTerminalError\(e\)\) gate\.stop\(e\?\.code \|\| e\?\.message \|\| ''\);\s*throw e;/, '终态失败置位并原样抛出（不吞余额不足 / CREDIT_CAP）');
  assert.match(src, /async function runAnalyze\(S, ctx, shared, gate = makeAbortGate\(ctx\)\)/, 'runAnalyze 接收闸门');
  const shotBody = src.slice(src.indexOf('const shots = await mapLimit'), src.indexOf('ctx.log(`看完了'));
  assert.match(shotBody, /gate\.check\(\); \/\/ 2026-12-22（取消）：排队中的镜头/, '逐镜头看图循环每镜头前检查');
  assert.match(shotBody, /const out = await S\.llm\(ctx, 'shotVision'/, '仍正常发 LLM');
  const cutBody = src.slice(src.indexOf('const cut = await mapLimit'), src.indexOf('const out = [];', src.indexOf('const cut = await mapLimit')));
  assert.match(cutBody, /gate\.check\(\); \/\/ 2026-12-22（取消）/, '切段循环每段前检查');
  // bgm：separateBgm 开始下一项（分轨 / 转写）前 check，取消错误不落到 fallback
  const bgm = src.slice(src.indexOf('export async function separateBgm'), src.indexOf('export function makeSharedSource'));
  assert.match(bgm, /gate = null \}, deps = \{ probe, meanVolume \}\)/, 'separateBgm 加可选 gate，旧调用兼容');
  const checks = bgm.match(/gate\?\.check\?\.\(\);/g) || [];
  assert.ok(checks.length >= 3, '分轨前、分轨后、转写前都有检查');
  assert.match(bgm, /if \(e\?\.code === ERR\.CANCELLED\) throw e;[\s\S]{0,200}原片背景音乐没分出来/, '取消不被吞成 fallback');
  assert.match(bgm, /if \(e\?\.code === ERR\.CANCELLED\) throw e;\s*\/\/ 检查做不了就不敢用/, '转写前取消不落成「检查没完成」');
  assert.match(src, /separateBgm\(S, ctx, \{ manifest, meta, prefix, sentences, srcFile: await shared\.getOrNull\(manifest\.sourceKey\), gate \}\)/, 'bgmJob 传入闸门');
  // overlays：传 aborted 回调 + 本地 S.llm 守卫；aborted 后抛 CancelledError 不落成 done 检查点
  const ov = src.slice(src.indexOf("const startOverlays = () => onceStep(ctx, 'overlays'"), src.indexOf('overlaysJob?.catch'));
  assert.match(ov, /gate\.check\(\);\s*\n\s*\/\/ 2026-12-22（取消）/, 'overlays 起头前检查');
  assert.match(ov, /const sGuard = Object\.create\(S\);/, '用原型继承包一层 S，不复制 S');
  assert.match(ov, /sGuard\.llm = \(c, promptId, params, opts\) => \{ gate\.check\(\); return S\.llm\(c, promptId, params, opts\); \};/, '置位后不再发新的 LLM 请求（在途的拦不住）');
  assert.match(ov, /recordOverlays\(sGuard, ctx, \{ src: await shared\.get\(manifest\.sourceKey\), end: useLen, dir, aborted: gate\.isAborted \}\)/, '给 recordOverlays 传 aborted 回调（待 text-plan.js 接入）');
  assert.match(ov, /if \(gate\.isAborted\(\)\) throw new CancelledError\(\);/, '半成品不落检查点');
  assert.match(ov, /e\?\.code === ERR\.CANCELLED\) throw e; ctx\.warn\(`原片上的字/, '取消 / 余额不足都不被吞');
  // textTiming 也传 gate
  assert.match(src, /measureTextSpans\(S, ctx, \{ sourceKey: manifest\.sourceKey, shots, srcFile: await shared\.getOrNull\(manifest\.sourceKey\), gate \}\)/, '文字时间也感知取消');
});

test('OPT-A7-3 separateBgm 行为：闸门已置位时不发分轨/转写，抛 CANCELLED 不返回 fallback（不污染检查点）', async () => {
  const { separateBgm, makeAbortGate } = await import('../src/pipeline/analyze.js');
  let sepCalls = 0;
  const S = {
    cfg: { providerMode: 'mock' },
    providers: { audioSep: { enabled: true, separate: async () => { sepCalls++; return { file: 'f', cost: 0.1 }; } }, asr: { name: 'x', transcribe: async () => { sepCalls++; return { sentences: [], cost: 0.1 }; } } },
    tmpDir: () => 'tmp',
    rmTmp: () => {},
    localCopy: async () => 'src.mp4',
    putFile: async () => 'k',
    modelUrl: async () => '',
    recordCost: () => {},
  };
  const logs = [];
  const ctx = { log: () => {}, warn: (m) => logs.push(m), checkCancel: () => {} };
  const gate = makeAbortGate(ctx);
  gate.stop('主链路已失败');
  await assert.rejects(
    () => separateBgm(S, ctx, { manifest: { sourceKey: 'p/src.mp4' }, meta: { hasAudio: true, duration: 10 }, prefix: 'p', sentences: [], gate }, { probe: async () => ({ duration: 10 }), meanVolume: async () => -20 }),
    (e) => e.code === 'CANCELLED',
    '取消错误原样抛给 onceStep（不落 done）',
  );
  assert.equal(sepCalls, 0, '分轨 / 转写一次都没发');
  assert.equal(logs.length, 0, '不打印「改用节奏相近的音乐」');
});

test('OPT-A7-4 切段逐段检查点：每段包在 ctx.step(cut:序号:起止[:参考窗])，key 含边界；输出 index 仍重排', () => {
  const src = analyzeSrc();
  const at = src.indexOf('const cut = await mapLimit(plan, cutLimit');
  const body = src.slice(at, src.indexOf('const out = [];', at));
  assert.match(body, /const segStep = `cut:\$\{i\}:\$\{Number\(s\.start\)\.toFixed\(2\)\}-\$\{Number\(s\.end\)\.toFixed\(2\)\}\$\{win \? `:r\$\{win\.start\.toFixed\(2\)\}-\$\{win\.end\.toFixed\(2\)\}` : ''\}`;/, '检查点 key 带序号、边界、参考窗（边界变了不会误用旧片段）');
  assert.match(body, /const clipKey = await ctx\.step\(segStep, async \(\) => \{/, '每段自己的检查点');
  assert.match(body, /await cutSegment\(src, win \? win\.start : s\.start, win \? win\.end : s\.end, file\);/, '切段仍在检查点回调里');
  assert.match(body, /await S\.putFile\(k, file\);/, '上传也在检查点回调里（做好就缓存，重试不再重编码/重传）');
  assert.match(body, /return fallback\?\.clipKey \|\| null;/, '切不出来退回预制片段，结果也缓存');
  assert.match(body, /if \(!clipKey\) \{[\s\S]{0,200}return null; \}/, '没画面跳过该段');
  // 重试时外层 semantic 重算 plan（确定性），切好的段由 ctx.step 直接返回缓存的 clipKey
  const after = src.slice(src.indexOf('const out = [];', at));
  assert.ok(after.indexOf('index: out.length') > 0, '输出仍按序重排 index（兼容 speed2 断言）');
});
