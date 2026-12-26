// 2026-12-22 提速：继续压缩「看原视频」流水线的等待，4 处改动，这里锁住不依赖 ffmpeg / 网络的纯逻辑部分。
//   1. toDataUrl 小图跳过 ffmpeg：imageSize 纯 JS 读 PNG/JPEG 文件头，已经不大于 maxEdge 直接读原图
//   2. recordOverlays：视觉批次 visionJob 与 OCR 两路并发，两路都回来后按 frames 顺序做 frameLines 合并
//   3. analyze.js：ASR 后立刻起 overlaysJob 与逐镜头看图并行；textTiming 与风格锚 / 穿搭三路并发；
//      measureTextSpans 逐条量灰度图改用 mapLimit；切段改用 mapLimit 限并发且仍按 plan 顺序、index 重排
//   4. 切段并发配置项 segment.cutConcurrency（SEGMENT_CUT_CONCURRENCY，默认 3，夹 1~4）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('SPEED2-1 imageSize：读最小 PNG 头与带 SOF0 的 JPEG 头的宽高；乱码/短 buffer 返回 null', async () => {
  const { imageSize } = await import('@lj/media');

  // 最小 PNG：8 字节签名 + 4 字节长度 + 'IHDR' + 宽(4,BE) + 高(4,BE) = 24 字节
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(1280, 16);
  png.writeUInt32BE(720, 20);
  assert.deepEqual(imageSize(png), { width: 1280, height: 720 }, 'PNG 宽高按大端读出');

  // 改成 PNG 的 10x9 小图
  const small = Buffer.from(png);
  small.writeUInt32BE(10, 16);
  small.writeUInt32BE(9, 20);
  assert.deepEqual(imageSize(small), { width: 10, height: 9 });

  // 最小 JPEG：FFD8 + 一段 APP0（跳过）+ SOF0（高在段内 5..6，宽在 7..8，大端）
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, // APP0 len=16，整段跳过
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x04, 0x38, 0x07, 0x80,                   // SOF0：高 1080，宽 1920
    0, 0, 0, 0, 0, 0, 0, 0, 0,
  ]);
  assert.deepEqual(imageSize(jpeg), { width: 1920, height: 1080 }, 'JPEG 在 SOF0 里读出宽高');

  // 只有 SOF0、没有前置段也要认
  const bareJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0xd0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(imageSize(bareJpeg), { width: 720, height: 480 });

  // 乱码 / 短 buffer / 宽高为 0 都返回 null，不抛错
  assert.equal(imageSize(Buffer.alloc(0)), null, '空 buffer');
  assert.equal(imageSize(Buffer.from([0x89, 0x50, 0x4e, 0x47])), null, '短于 24 字节的 PNG 头');
  assert.equal(imageSize(Buffer.alloc(24, 0x41)), null, '乱码');
  const zeroPng = Buffer.from(png);
  zeroPng.writeUInt32BE(0, 16);
  assert.equal(imageSize(zeroPng), null, '宽为 0 视为读不出来');
  assert.equal(imageSize(null), null);
});

test('SPEED2-2 toDataUrl：声明 10x9 的小 PNG 跳过 ffmpeg，直接返回原图 base64；源码里跳过判断在 ffmpeg 之前', async () => {
  const { toDataUrl } = await import('@lj/media');
  const { imageSize } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-toDataUrl-'));
  try {
    // 头声明 10x9 的 PNG：签名 + IHDR 长度 + IHDR + 宽/高 + 位深/色彩类型/压缩/滤波/隔行 + CRC
    const png = Buffer.alloc(8 + 4 + 4 + 4 + 4 + 5 + 4);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(10, 16);
    png.writeUInt32BE(9, 20);
    png.set([8, 2, 0, 0, 0], 24);
    assert.deepEqual(imageSize(png), { width: 10, height: 9 }, '测试素材本身能被 imageSize 读出 10x9');
    const file = join(dir, 'small.png');
    writeFileSync(file, png);
    const got = await toDataUrl(file, { maxEdge: 960 });
    assert.equal(got, `data:image/png;base64,${png.toString('base64')}`, '原样 base64 且 mime 是 png（证明没走 ffmpeg 缩放分支）');
  } finally { rmSync(dir, { recursive: true, force: true }); }

  const media = readFileSync(join(process.cwd(), 'packages', 'media', 'src', 'index.js'), 'utf8');
  const start = media.indexOf('export async function toDataUrl');
  assert.ok(start > 0, '找得到 toDataUrl 定义');
  const body = media.slice(start);
  const skipAt = body.indexOf('if (sz && sz.width <= maxEdge && sz.height <= maxEdge');
  const ffmpegAt = body.indexOf('await ffmpeg(');
  assert.ok(skipAt > 0, '有「已不大于 maxEdge 就跳过」的判断');
  assert.ok(ffmpegAt > 0, '仍有需要缩放时的 ffmpeg 分支');
  assert.ok(skipAt < ffmpegAt, '跳过判断在 ffmpeg 调用之前');
  assert.match(body, /!\(isJpeg && jpegHasExif\(raw\)\)/, '带 EXIF 的 JPEG 不跳过（交给 ffmpeg 自动转正）');
  assert.match(body, /return `data:\$\{mimeOf\(file\)\};base64,\$\{raw\.toString\('base64'\)\}`/, '跳过时直接返回原图 dataURL');
});

test('SPEED2-3 recordOverlays：视觉 visionJob 与 OCR 在同一个 Promise.all 并发，frameLines 合并在两路都回来之后', async () => {
  const src = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'text-plan.js'), 'utf8');

  assert.match(src, /const visionJob = mapLimit\(batches, visLimit,/, '视觉按批用 mapLimit 限并发');
  assert.match(src, /const \[, gotOcr\] = await Promise\.all\(\[visionJob, mapLimit\(frames, visLimit \* 2, ocrOne\)\]\)/, '两路一起发出去并等两路都回来');

  const visionAt = src.indexOf('const visionJob = mapLimit(batches');
  const bothAt = src.indexOf('await Promise.all([visionJob, mapLimit(frames');
  const mergeAt = src.indexOf('for (const [i, fr] of frames.entries()) lines.push(...frameLines(');
  assert.ok(visionAt > 0 && bothAt > 0 && mergeAt > 0, '三段结构都在');
  assert.ok(visionAt < bothAt, 'visionJob 先起头');
  assert.ok(bothAt < mergeAt, 'frameLines 合并在 Promise.all 之后（两路都回来才合）');
  assert.match(src, /lines\.push\(\.\.\.frameLines\(fr\.t, gotOcr\[i\] \|\| \[\], vis\.get\(fr\.t\) \|\| null, nearItems\(fr\.t\)\)\)/, '按 frames 顺序逐帧合并 OCR 与视觉结果');
});

test('SPEED2-4 analyze.js：overlaysJob / 三路并发 / mapLimit 切段的结构断言', async () => {
  const src = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'analyze.js'), 'utf8');

  // ① overlaysJob 在 ASR 后、逐镜头看图之前起头；结果在 semantic 切段之后才收
  const overlaysStart = src.indexOf("const startOverlays = () => onceStep(ctx, 'overlays'");
  const shotsAt = src.indexOf('const shots = await mapLimit');
  const semanticAt = src.indexOf("ctx.step('semantic'");
  const overlaysAwait = src.indexOf('await overlaysJob');
  assert.ok(overlaysStart > 0, 'overlaysJob 用 onceStep 起头（重试不重复扣费）');
  assert.ok(overlaysStart < shotsAt, 'overlaysJob 在逐镜头看图之前起头（并行）');
  assert.ok(semanticAt > 0 && overlaysAwait > semanticAt, 'await overlaysJob 在 semantic 切段之后');
  assert.match(src, /const timeline = analysisTimeline/g);
  assert.equal((src.match(/const timeline = analysisTimeline/g) || []).length, 1, 'timeline 只声明一次');
  assert.ok(src.indexOf('const useLen = timeline?.mode') < overlaysStart, 'useLen 在起 overlaysJob 之前算好');

  // ② textTiming / 风格锚 / 穿搭都先起头；2026-12-25（D103）起主链路只等穿搭，另外两步拼分镜前再收（风格锚用 spansApplied 闸门等 span 写回后再读 collectTexts）
  const spansAt = src.indexOf("const spansP = ctx.step('textTiming'");
  const appliedAt = src.indexOf('const spansApplied = spansP.then(');
  const styleAt = src.indexOf("const styleData = onceStep(ctx, 'style'");
  const looksAt = src.indexOf('const looks0 = looksEarly.then(');
  const allAt = src.indexOf('const [styleRes] = await Promise.all([styleData, spansApplied])');
  assert.ok(spansAt > 0 && appliedAt > 0 && styleAt > 0 && looksAt > 0 && allAt > 0, '三步都先起头再统一 await');
  assert.ok(spansAt < allAt && styleAt < allAt && looksAt < allAt, '三个 promise 都在收结果之前发起');
  assert.ok(src.indexOf('await looks0') > looksAt && src.indexOf('await looks0') < src.indexOf("ctx.step('semantic'") && allAt > src.indexOf("ctx.step('semantic'"), '切段只等穿搭，不等风格锚');
  assert.ok(src.indexOf('await spansApplied;') > styleAt && src.indexOf('await spansApplied;') < allAt, '风格锚在取 collectTexts 之前等 span 写回');

  // ③ measureTextSpans 逐条量灰度图改用 mapLimit(list, 3, ...)
  assert.match(src, /async function measureTextSpans[\s\S]{0,600}mapLimit\(list, 3, async/, 'measureTextSpans 用 mapLimit 限并发 3');

  // ④ 切段 mapLimit 限并发、结果按 plan 顺序、index 重排
  assert.match(src, /const cutLimit = Math\.max\(1, Math\.min\(4, S\.cfg\.segment\?\.cutConcurrency \?\? 3\)\)/, '切段并发读配置并夹 1~4');
  assert.match(src, /const cut = await mapLimit\(plan, cutLimit, async \(s, i\) =>/, '切段改用 mapLimit');
  const cutAt = src.indexOf('const cut = await mapLimit(plan, cutLimit');
  const reindexAt = src.indexOf('index: out.length', cutAt);
  assert.ok(cutAt > 0 && reindexAt > cutAt, '跳过段后按输出顺序重排 index');
});

test('SPEED2-5 切段并发配置：SEGMENT_CUT_CONCURRENCY 默认 3，设 1 得 1，设 99 夹到 4', async () => {
  // 现有 speed 测试同样写法：临时改环境变量、结束恢复；PROVIDER_MODE=mock 避免读到真实模式
  const withEnv = (kv, fn) => {
    const old = {};
    for (const k of Object.keys(kv)) { old[k] = process.env[k]; if (kv[k] === undefined) delete process.env[k]; else process.env[k] = kv[k]; }
    try { return fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
  };
  const origCut = process.env.SEGMENT_CUT_CONCURRENCY;
  const { loadConfig } = await import('../src/config.js');
  withEnv({ PROVIDER_MODE: 'mock', SEGMENT_CUT_CONCURRENCY: undefined }, () => {
    assert.equal(loadConfig().segment.cutConcurrency, 3, '默认 3');
  });
  withEnv({ PROVIDER_MODE: 'mock', SEGMENT_CUT_CONCURRENCY: '1' }, () => {
    assert.equal(loadConfig().segment.cutConcurrency, 1, '设 1 = 恢复串行');
  });
  withEnv({ PROVIDER_MODE: 'mock', SEGMENT_CUT_CONCURRENCY: '99' }, () => {
    assert.equal(loadConfig().segment.cutConcurrency, 4, '配太大夹到上限 4');
  });
  withEnv({ PROVIDER_MODE: 'mock', SEGMENT_CUT_CONCURRENCY: '0' }, () => {
    assert.equal(loadConfig().segment.cutConcurrency, 1, '配太小夹到下限 1');
  });
  // 环境变量已恢复：不该残留测试值
  assert.equal(process.env.SEGMENT_CUT_CONCURRENCY, origCut, '测试结束后环境变量恢复为原值');
});

test('SPEED2-6 mapLimit 复刻语义：5 个输入、limit 3、各耗时不同，输出顺序与输入一致且并发生效', async () => {
  // 复刻 analyze.js / text-plan.js 里的 mapLimit（fail-fast 版本）
  const mapLimit = async (list, limit, fn) => {
    const out = new Array(list.length);
    let i = 0, err = null;
    const worker = async () => {
      while (i < list.length && !err) {
        const k = i++;
        try { out[k] = await fn(list[k], k); } catch (e) { if (!err) err = e; return; }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
    if (err) throw err;
    return out;
  };

  // 输入 5 个、limit 3，耗时故意倒序/交错，结果仍按输入顺序
  const delays = [30, 5, 20, 1, 10];
  let running = 0, peak = 0;
  const got = await mapLimit([0, 1, 2, 3, 4], 3, async (x) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, delays[x]));
    running--;
    return `seg${x}`;
  });
  assert.deepEqual(got, ['seg0', 'seg1', 'seg2', 'seg3', 'seg4'], '耗时不同仍按输入顺序返回');
  assert.equal(peak, 3, '同时在跑的恰好压到 limit=3（并发生效且不超限）');

  // 切段形态：结果里某些段返回 null（切不出来被跳过），过滤后 index 按输出顺序重排
  const cut = await mapLimit([10, 20, 30, 40, 50], 3, async (s, i) => (i === 1 ? null : { s, at: i }));
  const out = [];
  for (const r of cut) { if (!r) continue; out.push({ index: out.length, start: r.s }); }
  assert.deepEqual(out.map((x) => x.index), [0, 1, 2, 3], '跳过的段不留空洞，index 连续');
  assert.deepEqual(out.map((x) => x.start), [10, 30, 40, 50], '顺序与 plan 一致');
});

test('SPEED2-7 makeSharedSource：同一原片 key 在并发/多次调用下只下载一次，失败不缓存，结束清理临时目录', async () => {
  const { makeSharedSource } = await import('../src/pipeline/analyze.js');
  let downloads = 0, cleaned = [];
  const S = {
    tmpDir: (p) => `tmp/${p}`,
    rmTmp: (d) => { cleaned.push(d); },
    localCopy: async (key, dir) => { downloads++; await new Promise((r) => setTimeout(r, 5)); if (key === 'bad') throw new Error('下载失败'); return `${dir}/${key.split('/').pop()}`; },
  };
  const shared = makeSharedSource(S);
  // 5 个并发调用 + 之后再来 1 个：只应真正下载 1 次，返回同一个本地路径
  const keys = Array.from({ length: 6 }, () => shared.get('acc/a/source.mp4'));
  const paths = await Promise.all(keys);
  assert.equal(downloads, 1, '并发/后续调用共用同一次下载');
  assert.equal(new Set(paths).size, 1, '返回同一个本地文件');
  await shared.get('acc/a/other.mp4');
  assert.equal(downloads, 2, '不同的 key 各自下载');
  // 失败不缓存：下一次还能重试
  await assert.rejects(() => shared.get('bad'), /下载失败/);
  await assert.rejects(() => shared.get('bad'), /下载失败/);
  assert.equal(downloads, 4, '失败的那次没有被缓存，第二次重新发起下载');
  shared.cleanup();
  assert.deepEqual(cleaned, ['tmp/src'], 'cleanup 删除共享临时目录');
  assert.equal(await shared.getOrNull(null), null, '没有 key 时返回 null（不会去下载）');
});

test('SPEED2-8 snapSegmentsToSentences：边界在硬切点附近时保留硬切点（不再被挪到句间停顿）；不传 hardCuts 行为不变', async () => {
  const { snapSegmentsToSentences } = await import('@lj/shared');
  const plan = [{ start: 0, end: 10, part: 'A' }, { start: 10, end: 20, part: 'B' }];
  const sents = [{ start: 0, end: 9.2, text: 'a' }, { start: 12, end: 20, text: 'b' }]; // 句间停顿中点 10.6
  const plain = snapSegmentsToSentences(plan, sents, { total: 20 });
  assert.equal(plain[0].end, 10.6, '不传 hardCuts：照旧吸附到最近的句间停顿');
  const kept = snapSegmentsToSentences(plan, sents, { total: 20, hardCuts: [10.2] });
  assert.equal(kept[0].end, 10.2, '边界 10.0 在硬切点 10.2 的 ±0.6 秒内：保留硬切点');
  const far = snapSegmentsToSentences(plan, sents, { total: 20, hardCuts: [14] });
  assert.equal(far[0].end, 10.6, '硬切点离边界很远：仍按句间停顿吸附');
});
