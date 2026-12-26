// 2026-12-22 优化（媒体缓存 / overlay 帧复用 / 字幕停顿时间轴 / ASR 长空白拆分 / 客户端预处理并行）
// 纯逻辑 + 源码结构断言，不依赖真实 ffmpeg（沙箱里 ffmpeg spawn 会 EFTYPE）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = process.cwd();
const read = (...p) => readFileSync(join(root, ...p), 'utf8');

/** 声明 w×h 的 PNG（前 24 字节够 imageSize 读出宽高；后面字节用来区分不同文件内容） */
function png(w, h, fill = 0) {
  const b = Buffer.alloc(40);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b.set([8, 2, 0, 0, 0, fill & 0xff, (fill >> 8) & 0xff], 24);
  return b;
}

// —— A1：recordOverlays 每帧 dataURL 只转一次 ——

test('OPT-A1 recordOverlays：每帧图只 toDataUrl 一次，OCR 重试复用同一个 Promise；并发结构与错误重抛不变', () => {
  const src = read('server', 'src', 'pipeline', 'text-plan.js');
  const a = src.indexOf('export async function recordOverlays');
  const b = src.indexOf('// —— 2.', a);
  assert.ok(a > 0 && b > a, '定位到 recordOverlays');
  const body = src.slice(a, b);
  assert.equal((body.match(/toDataUrl\(/g) || []).length, 1, 'recordOverlays 里只有一处 toDataUrl 调用（包在 frameUrl 缓存里）');
  assert.match(body, /const frameUrls = new Map\(\)/, '每帧的 dataURL Promise 表');
  assert.match(body, /const frameUrl = \(file, maxEdge = 960\) =>/, '按文件缓存转换 Promise');
  assert.match(body, /frameUrls\.delete\(k\)/, '转换失败从缓存删除，重试会重新转');
  assert.match(body, /images: \[\{ url: await frameUrl\(fr\.o\) \}\]/, 'OCR 用缓存（重试循环里不再重新 toDataUrl）');
  assert.match(body, /url: await frameUrl\(x\.f\)/, '视觉用缓存');
  assert.doesNotMatch(body, /toDataUrl\(fr\.o/, 'OCR 不再在重试循环里直接调 toDataUrl');
  // 原有并发 / 合并 / 重抛语义
  assert.match(body, /const visionJob = mapLimit\(batches, visLimit,/, '视觉按批限并发');
  assert.match(body, /const \[, gotOcr\] = await Promise\.all\(\[visionJob, mapLimit\(frames, visLimit \* 2, ocrOne\)\]\)/, '两路仍同时跑、一起等');
  assert.match(body, /lines\.push\(\.\.\.frameLines\(fr\.t, gotOcr\[i\] \|\| \[\], vis\.get\(fr\.t\) \|\| null, nearItems\(fr\.t\)\)\)/, '合并顺序不变');
  assert.equal((body.match(/ERR\.CREDIT_CAP \|\| e\?\.code === ERR\.CANCELLED\) throw e/g) || []).length, 2, 'vision 与 OCR 的 CREDIT_CAP / CANCELLED 重抛都在');
  assert.match(body, /if \(aborted\?\.\(\)\) throw new AppError\(ERR\.CANCELLED/, '取消回调：下一批看图 / 下一帧 OCR 前检查，取消错误照常抛');
  assert.ok(body.indexOf('const frameUrls = new Map()') < body.indexOf('const visionJob = mapLimit(batches'), '缓存在两路起头之前就位');
});

// —— A2：toDataUrl 有界 LRU 缓存 / in-flight 去重 / 失效 ——

test('OPT-A2 toDataUrl 缓存：命中不重复编码；in-flight 去重；失败不缓存；清空导出', async () => {
  const media = await import('@lj/media');
  const { toDataUrl, clearDataUrlCache, dataUrlCacheInfo, DATA_URL_CACHE_MAX } = media;
  assert.equal(typeof clearDataUrlCache, 'function', '导出 clearDataUrlCache');
  assert.equal(typeof dataUrlCacheInfo, 'function', '导出 dataUrlCacheInfo');
  assert.ok(DATA_URL_CACHE_MAX >= 300 && DATA_URL_CACHE_MAX <= 500, `缓存上限在 300~500：${DATA_URL_CACHE_MAX}`);

  const dir = mkdtempSync(join(tmpdir(), 'lj-opt-a2-'));
  try {
    clearDataUrlCache();
    const f1 = join(dir, 'a.png');
    const raw1 = png(10, 9, 1);
    writeFileSync(f1, raw1);
    const want1 = `data:image/png;base64,${raw1.toString('base64')}`;
    const u1 = await toDataUrl(f1, { maxEdge: 960 });
    assert.equal(u1, want1);
    assert.equal(dataUrlCacheInfo().size, 1);
    const u1b = await toDataUrl(f1, { maxEdge: 960 });
    assert.equal(u1b, want1, '二次调用命中缓存');
    assert.equal(dataUrlCacheInfo().size, 1, '命中不增加条目');

    // 不存在的文件：拒绝且不缓存、不残留 in-flight
    await assert.rejects(() => toDataUrl(join(dir, 'nope.png'), { maxEdge: 960 }));
    assert.equal(dataUrlCacheInfo().size, 1, '失败不写缓存');
    assert.equal(dataUrlCacheInfo().inflight, 0, '失败不残留 in-flight');
    await assert.rejects(() => toDataUrl(join(dir, 'nope.png'), { maxEdge: 960 }));

    // 并发相同调用合并：只留一个 in-flight Promise，结果一致
    clearDataUrlCache();
    const ps = Array.from({ length: 5 }, () => toDataUrl(f1, { maxEdge: 960 }));
    assert.equal(dataUrlCacheInfo().inflight, 1, '5 个并发调用合并成 1 个 in-flight');
    const got = await Promise.all(ps);
    assert.ok(got.every((x) => x === want1), '并发调用拿到同一结果');
    assert.equal(dataUrlCacheInfo().inflight, 0, '完成后清掉 in-flight');
    assert.equal(dataUrlCacheInfo().size, 1, '完成后写入缓存');

    // 不同 maxEdge 是不同 key
    const u12 = await toDataUrl(f1, { maxEdge: 1280 });
    assert.equal(u12, want1);
    assert.equal(dataUrlCacheInfo().size, 2, 'maxEdge 进 key');

    // 文件被覆盖（大小 / 内容变）→ 新 key，重新读
    clearDataUrlCache();
    const f2 = join(dir, 'b.png');
    writeFileSync(f2, png(10, 9, 2));
    const oldU = await toDataUrl(f2, { maxEdge: 960 });
    const rawNew = Buffer.concat([png(10, 9, 3), Buffer.from('overwritten-more-bytes')]);
    writeFileSync(f2, rawNew);
    const newU = await toDataUrl(f2, { maxEdge: 960 });
    assert.notEqual(newU, oldU, '内容变了不再返回旧缓存');
    assert.equal(newU, `data:image/png;base64,${rawNew.toString('base64')}`);

    // 只改 mtime（大小不变）也失效
    clearDataUrlCache();
    const f3 = join(dir, 'c.png');
    writeFileSync(f3, png(10, 9, 4));
    const u3 = await toDataUrl(f3, { maxEdge: 960 });
    const changed = png(10, 9, 4); changed[30] = 0x55;
    writeFileSync(f3, changed);
    const t = new Date(Date.now() + 5000);
    utimesSync(f3, t, t);
    const u3b = await toDataUrl(f3, { maxEdge: 960 });
    assert.notEqual(u3b, u3, 'mtime 变了缓存失效');

    // clearDataUrlCache 清空
    clearDataUrlCache();
    const info = dataUrlCacheInfo();
    assert.equal(info.size, 0); assert.equal(info.bytes, 0); assert.equal(info.inflight, 0);
  } finally { clearDataUrlCache(); rmSync(dir, { recursive: true, force: true }); }
});

test('OPT-A2 缓存上限：写入超过上限条数后旧条目被淘汰，size 不超过 DATA_URL_CACHE_MAX', async () => {
  const { toDataUrl, clearDataUrlCache, dataUrlCacheInfo, DATA_URL_CACHE_MAX } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-opt-a2lru-'));
  try {
    clearDataUrlCache();
    const n = DATA_URL_CACHE_MAX + 6;
    let lastFile, lastRaw;
    for (let i = 0; i < n; i++) {
      const f = join(dir, `f${i}.png`);
      const raw = png(10, 9, i);
      writeFileSync(f, raw);
      await toDataUrl(f, { maxEdge: 960 });
      if (i === n - 1) { lastFile = f; lastRaw = raw; }
    }
    const info = dataUrlCacheInfo();
    assert.equal(info.size, DATA_URL_CACHE_MAX, '条数封顶在上限');
    assert.ok(info.bytes <= info.maxBytes, '总字节数不超过上限');
    assert.equal(await toDataUrl(lastFile, { maxEdge: 960 }), `data:image/png;base64,${lastRaw.toString('base64')}`, '最近的条目仍在');
    clearDataUrlCache();
    rmSync(dir, { recursive: true, force: true });
  } finally { clearDataUrlCache(); rmSync(dir, { recursive: true, force: true }); }
});

// —— B3：字幕时间轴 / 停顿解析 ——

test('OPT-B3 parseSilenceLog：逐行配对；末尾静音按文件时长补全；坏行忽略', async () => {
  const { parseSilenceLog } = await import('../src/pipeline/text-plan.js');
  const log = [
    '  Duration: 00:00:10.50, start: 0.000000, bitrate: 64 kb/s',
    '[silencedetect @ 0000] silence_start: 1.2',
    '[silencedetect @ 0000] silence_end: 1.5 | silence_duration: 0.3',
    '[silencedetect @ 0000] silence_start: 4',
    '[silencedetect @ 0000] silence_end: 4.4 | silence_duration: 0.4',
    '[silencedetect @ 0000] silence_start: 9.1',
  ].join('\n');
  assert.deepEqual(parseSilenceLog(log), [[1.2, 1.5], [4, 4.4]], '没给文件时长时末尾未闭合的静音丢掉（兼容原行为）');
  assert.deepEqual(parseSilenceLog(log, { end: 10.5 }), [[1.2, 1.5], [4, 4.4], [9.1, 10.5]], '末尾静音补到文件结束');
  assert.deepEqual(parseSilenceLog('silence_start: -0.0\r\nsilence_end: 0.3\r\n'), [[0, 0.3]], '负数起点归 0、CRLF 正常');
  assert.deepEqual(parseSilenceLog(''), [], '空日志');
  assert.deepEqual(parseSilenceLog(null, { end: 3 }), [], 'null 日志');
  assert.deepEqual(parseSilenceLog('silence_end: 2\nsilence_start: 1\nsilence_end: 1.5'), [[1, 1.5]], '没有 start 的 end 忽略');
});

test('OPT-B3 speechPauses / buildTextPlan：停顿检测有界缓存 + 单声道 16k；各段停顿并行发起；timeChunks 语义不变', async () => {
  const src = read('server', 'src', 'pipeline', 'text-plan.js');
  const sp = src.slice(src.indexOf('export function parseSilenceLog'), src.indexOf('/** 原片时间 → 新片时间'));
  assert.match(sp, /-ac', '1', '-ar', '16000'/, '先下混单声道 16k 再 silencedetect');
  assert.match(sp, /parseSilenceLog\(log, \{ end: dur \}\)/, '用新解析器 + Duration 补全末尾静音');
  assert.match(sp, /const pauseCache = new Map\(\)/, '停顿结果有缓存');
  assert.match(sp, /pauseCache\.get\(key\)/, '相同文件（mtime+size 未变）直接命中');
  assert.match(sp, /PAUSE_CACHE_MAX/, '缓存有上限');
  const btp = src.slice(src.indexOf('export async function buildTextPlan'), src.indexOf('// —— 4.'));
  assert.match(btp, /const needPauses = segs\.map\(/, '各段停顿检测先各自起头');
  assert.match(btp, /const allPauses = await Promise\.all\(needPauses\)/, '并行等待所有段');
  assert.ok(btp.indexOf('await Promise.all(needPauses)') < btp.indexOf('for (const [si, s] of segs.entries())'), '等齐后再逐段排字幕');

  // 运行时：音频文件不存在时 speechPauses 返回 []（解码失败不挡流程），清缓存导出可用
  const { speechPauses, clearSpeechPausesCache, buildTextPlan, timeChunks } = await import('../src/pipeline/text-plan.js');
  assert.equal(typeof clearSpeechPausesCache, 'function');
  clearSpeechPausesCache();
  assert.deepEqual(await speechPauses(join(tmpdir(), 'lj-no-such-audio-xyz.mp3')), []);
  assert.deepEqual(await speechPauses(''), []);

  // timeChunks 现有语义不变：分界吸到停顿中点、连续不重叠
  const tc = timeChunks([{ text: '我们这套满钻复古手镯' }, { text: '有没有之前戴过的姐妹' }], { start: 0.9, end: 5.2, pauses: [[3.3, 3.6]] });
  assert.equal(tc[0].end, 3.45);
  assert.equal(tc[1].start, 3.45);
  assert.equal(tc[0].start, 0.9);
  assert.equal(tc[1].end, 5.2);

  // buildTextPlan 多段无音频仍能排字幕
  const plan = await buildTextPlan({ width: 1080, height: 1920, duration: 10, segs: [
    { from: 0, to: 4, newStart: 0, newDur: 4, plan: { subs: [{ text: '第一句字幕' }, { text: '第二句' }] } },
    { from: 4, to: 8, newStart: 4, newDur: 4, plan: { subs: [{ text: '第三句字幕' }, { text: '第四句' }] } },
  ] });
  const subs = plan.items.filter((x) => x.type === 'subtitle');
  assert.equal(subs.length, 4);
  assert.ok(Math.abs(subs[0].start - 0) < 1e-9 && Math.abs(subs[1].end - 4) < 1e-9, '第一段字幕填满本段');
  assert.ok(Math.abs(subs[2].start - 4) < 1e-9 && Math.abs(subs[3].end - 8) < 1e-9, '第二段字幕在本段内');
});

// —— B6：ASR 句子内部长静音拆分 ——

const envOf = (sec, quiet) => Array.from({ length: Math.round(sec / 0.05) }, (_, i) => (quiet.some(([a, b]) => i * 0.05 >= a - 1e-9 && i * 0.05 <= b + 1e-9) ? -40 : -25));

test('OPT-B6 silenceRuns：找出连续安静区间；短于 minDur 的不算；到结尾的静音也算', async () => {
  const { silenceRuns } = await import('@lj/shared');
  const env = envOf(5, [[1.0, 1.5], [2.0, 2.1], [3.5, 4.9]]);
  const runs = silenceRuns(env, { step: 0.05, minDb: -32, minDur: 0.3 });
  assert.equal(runs.length, 2, '0.1 秒的短停顿不算');
  assert.ok(Math.abs(runs[0].start - 1.0) < 1e-9 && Math.abs(runs[0].end - 1.5) < 1e-9);
  assert.ok(Math.abs(runs[1].start - 3.5) < 1e-9 && runs[1].end >= 4.9, `到结尾的静音 ${runs[1].end}`);
  assert.deepEqual(silenceRuns([], {}), []);
});

test('OPT-B6 calibrateSentences：一句话跨了长静音 → 拆成两句，边界落在静音两端，字级时间 / 文本跟着分；句间停顿中点变化', async () => {
  const { calibrateSentences, sentenceGaps, snapSegmentsToSentences } = await import('@lj/shared');
  const text = '一二三四五六七八';
  const sents = [{ start: 0, end: 8, text, words: [...text].map((w, k) => ({ w, s: k, e: k + 1 })) }];
  const env = envOf(10, [[3.0, 4.0]]); // 1.05 秒长静音
  const out = calibrateSentences(sents, env);
  assert.equal(out.length, 2, '单句跨长静音也拆');
  assert.equal(out[0].start, 0); assert.ok(Math.abs(out[0].end - 3.0) < 1e-9, `左片结束 ${out[0].end}`);
  assert.ok(Math.abs(out[1].start - 4.0) < 1e-9, `右片开始 ${out[1].start}`); assert.equal(out[1].end, 8);
  assert.equal(out[0].text, '一二三四', '文本按字的时间分片');
  assert.equal(out[1].text, '五六七八');
  assert.equal(out[0].words.length, 4); assert.equal(out[1].words.length, 4);
  assert.equal(out[0].words[0].w, '一'); assert.equal(out[1].words[3].w, '八');
  assert.equal(sentenceGaps(out)[0], 3.5, '句间停顿中点落在长静音正中');
  // 切段吸附：边界 5 会吸到 3.5（长静音里），不再落在句子中间
  const snapped = snapSegmentsToSentences([{ start: 0, end: 5, part: 'A' }, { start: 5, end: 8, part: 'B' }], out, { total: 8 });
  assert.equal(snapped[0].end, 3.5);
  assert.equal(snapped[1].start, 3.5);
  // splitSilence: 0 可关闭（保持旧行为：不拆）
  const off = calibrateSentences(sents, env, { splitSilence: 0 });
  assert.equal(off.length, 1);
  assert.equal(off[0].start, 0); assert.equal(off[0].end, 8);
});

test('OPT-B6 短静音不拆（默认 minSilence 0.8）；没有 words 时按片长占比切文本且拼回原文；多处静音拆多片', async () => {
  const { calibrateSentences } = await import('@lj/shared');
  const words = [...'一二三四'].map((w, k) => ({ w, s: k, e: k + 1 }));
  const shortEnv = envOf(6, [[2.0, 2.4]]); // 0.45 秒
  const noSplit = calibrateSentences([{ start: 0, end: 4, text: '一二三四', words }], shortEnv);
  assert.equal(noSplit.length, 1, '短于 0.8 秒的静音不拆');

  // 没有 words：按说话片长占比切文本
  const text = '甲乙丙丁戊己庚辛壬癸';
  const env = envOf(8, [[2.0, 3.0]]);
  const out = calibrateSentences([{ start: 0, end: 6, text }], env);
  assert.equal(out.length, 2);
  assert.equal(out[0].text + out[1].text, text, '拼回去和原文一字不差');
  assert.equal(out[0].end, 2); assert.equal(out[1].start, 3);
  assert.equal([...out[0].text].length, 4, '左边 2 秒 / 总共 5 秒说话时间 → 4 个字');

  // 多处长静音 → 3 片
  const env2 = envOf(10, [[2.0, 2.8], [5.0, 5.8]]);
  const t2 = '一二三四五六七八九十';
  const multi = calibrateSentences([{ start: 0, end: 9, text: t2, words: [...t2].map((w, k) => ({ w, s: k, e: k + 1 })) }], env2);
  assert.equal(multi.length, 3);
  assert.equal(multi.map((x) => x.text).join(''), t2);
  assert.ok(multi[0].end <= 2.0 + 1e-9 && multi[1].start >= 2.8 - 1e-9 && multi[2].start >= 5.8 - 1e-9);
});

test('OPT-B6 兼容：calibrateSentences 原有句间校准（D95-1）语义不变', async () => {
  const { calibrateSentences } = await import('@lj/shared');
  const sents = [
    { start: 0, end: 5.388, text: '哈喽，我们这个5%氨甲环酸，有没有之前用过这个精华的，可以出来打一个反馈啊。', words: [{ w: '哈', s: 0, e: 0.149 }, { w: '啊。', s: 5.238, e: 5.388 }] },
    { start: 5.388, end: 14.368, text: '跟大家说一个事情，就是我们要升级了。' },
  ];
  const out = calibrateSentences(sents, envOf(15, [[4.15, 4.25]]));
  assert.equal(out.length, 2, '0.1 秒的停顿不拆句');
  assert.ok(Math.abs(out[0].end - 4.15) < 0.06, `第一句结束 ${out[0].end}`);
  assert.ok(Math.abs(out[1].start - 4.25) < 0.06, `第二句开始 ${out[1].start}`);
  assert.equal(out[0].asrEnd, 5.388);
  assert.ok(out[0].words.at(-1).e <= out[0].end + 1e-6, '字级时间缩到新的范围里');
  const same = calibrateSentences(sents, envOf(15, []));
  assert.equal(same[0].end, 5.388);
  assert.equal(same.length, 2);
});

// —— A5：客户端预处理并行 / 上传并发 ——

test('OPT-A5 prepVideo / extractKeyframes 源码结构：cover 与 detectShots 并行、keyframes 与 cover 并行、关键帧限并发', () => {
  const src = read('client', 'src', 'agent', 'prep.js');
  const coverAt = src.indexOf('const coverP = extractFrame(');
  const awaitShotsAt = src.indexOf('await shotsP');
  assert.ok(coverAt > 0 && awaitShotsAt > coverAt, '封面抽帧先起头再等 shots（与 detectShots 并行）');
  assert.match(src, /const \[kfs, cover\] = await Promise\.all\(\[extractKeyframes\(file, shots, join\(workDir, 'keyframes'\)\), coverP\]\)/, '关键帧与封面并行等');
  const media = read('packages', 'media', 'src', 'index.js');
  const ek = media.slice(media.indexOf('export async function extractKeyframes'), media.indexOf('/**', media.indexOf('export async function extractKeyframes') + 10));
  assert.match(ek, /concurrency = 3/, 'extractKeyframes 支持并发上限');
  assert.match(ek, /await Promise\.all\(Array\.from\(\{ length: limit \}, worker\)\)/, '多个镜头限并发抽取');
  assert.match(ek, /res\[k\] = files/, '结果仍按 shots 顺序放回');
});

test('OPT-A5 extractKeyframes：空镜头列表不启动 ffmpeg，返回 []', async () => {
  const { extractKeyframes } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-opt-a5-'));
  try {
    assert.deepEqual(await extractKeyframes('no-such.mp4', [], join(dir, 'kf')), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OPT-A5 uploadPrep：按并发上限并行上传，进度 ratio 只增不减，清单 key 正确', async () => {
  const { uploadPrep } = await import('../../client/src/agent/prep.js');
  const dir = mkdtempSync(join(tmpdir(), 'lj-opt-a5up-'));
  try {
    const files = {};
    for (const n of ['source.mp4', 'cover.jpg', 'k0.jpg', 'k1.jpg', 'k2.jpg', 'k3.jpg']) {
      files[n] = join(dir, n);
      writeFileSync(files[n], Buffer.alloc(100 + n.length * 10, 1));
    }
    const prep = {
      meta: { duration: 3 },
      cover: files['cover.jpg'],
      shots: [0, 1].map((i) => ({ index: i, start: i * 1.5, end: i * 1.5 + 1.5, duration: 1.5, keyframes: { first: files[`k${i * 2}.jpg`], mid: files[`k${i * 2 + 1}.jpg`] } })),
      segments: [],
    };
    const delays = [40, 5, 25, 1, 15, 30];
    let n = 0, running = 0, peak = 0;
    const events = [];
    const uploaded = [];
    const manifest = await uploadPrep(prep, {
      source: files['source.mp4'], prefix: 'acc/a/proj/p', concurrency: 3,
      upload: async (key, buf) => {
        const d = delays[n++ % delays.length];
        running++; peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, d));
        running--;
        uploaded.push([key, buf.length]);
      },
      onProgress: (x) => events.push({ ...x }),
    });
    assert.equal(peak, 3, '同时最多 3 路上传（并发生效且不超上限）');
    assert.equal(events.length, 6, '每个文件完成回调一次');
    assert.ok(events.every((e) => e.stage === 'upload' && /^上传 \d+\/6$/.test(e.text)));
    for (let i = 1; i < events.length; i++) assert.ok(events[i].ratio >= events[i - 1].ratio, `ratio 不回退：${events.map((e) => e.ratio).join(',')}`);
    assert.ok(Math.abs(events.at(-1).ratio - 1) < 1e-9, '最后 ratio = 1');
    assert.equal(manifest.sourceKey, 'acc/a/proj/p/source.mp4');
    assert.equal(manifest.coverKey, 'acc/a/proj/p/cover.jpg');
    assert.equal(manifest.shots.length, 2);
    assert.match(manifest.shots[0].keyframes.first, /^acc\/a\/proj\/p\/keyframes\/k0\.jpg$/);
    assert.match(manifest.shots[1].keyframes.mid, /^acc\/a\/proj\/p\/keyframes\/k3\.jpg$/);
    assert.equal(uploaded.length, 6, '六个文件都上传了');

    // concurrency: 1 时退回串行
    let cur = 0; peak = 0;
    await uploadPrep(prep, { source: files['source.mp4'], prefix: 'x', concurrency: 1, upload: async () => { cur++; peak = Math.max(peak, cur); await new Promise((r) => setTimeout(r, 2)); cur--; } });
    assert.equal(peak, 1, 'concurrency=1 时串行');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
