// 红狐数据（RedFox）接入：服务端直连抖音找对标 + 无水印下载（客户不用扫码登录抖音）。
// 全部用假的 fetch / 假的媒体工具，不联网、不花钱；测试里的密钥是假的占位串。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeRedfox, mapItem, toSeconds, isImagePost, toUnix, workIdOf, filterDuration, SEARCH_PATH, DOWNLOAD_PATH } from '../src/providers/redfox/index.js';
import { mergeItems, memoryIds } from '../src/pipeline/find.js';
import { loadConfig, douyinLoginRequired, parseDotEnvLine } from '../src/config.js';

const FAKE_KEY = 'unit-test-placeholder-key';
const cfgOf = (extra = {}) => ({ benchmark: { provider: 'redfox' }, redfox: { apiKey: FAKE_KEY, baseUrl: 'https://redfox.test', searchPool: 'quality', ...extra } });

/** 和红狐优质库真实返回同结构的一条（字段、类型照实测：duration 是毫秒） */
const row = (id, extra = {}) => ({
  accountName: '山取', accountType: '明星娱乐', audioUrl: 'https://a.test/m.mp3', authorId: '32277111101', authorLink: 'https://www.douyin.com/user/32277111101',
  authorUrl: 'https://p3.test/avatar.jpg', collectCount: 60892, commentCount: 12908, commentTopKeywords: ['终于', '链接', '好看'],
  content: '手串这样戴才显贵 #水晶 #手串', coverUrl: 'https://p3.test/cover.jpg', crawlTime: '2026-10-19 04:04:07', duration: 9000,
  followerCount: 8492177, isPromotion: 1, likeCount: 378676, publishTime: '2026-09-19 16:00:32', repostCount: 0, shareCount: 148877,
  title: '手串这样戴才显贵 #水晶 #手串', workId: String(id), workType: '视频', workUrl: 'https://www.iesdouyin.com/share/video/' + id, ...extra,
});

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body });
    return handler(url, body, opts);
  };
  f.calls = calls;
  return f;
}
const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data, headers: new Headers() });
const ok = (data) => json({ code: 2000, msg: '请求成功', data });

test('红狐字段映射：真实作品 ID、毫秒转秒、作者/数据/评论高频词，和客户端条目结构对齐', () => {
  const it = mapItem(row('7687122177283362048'));
  assert.equal(it.id, '7687122177283362048');
  assert.equal(it.platform, 'douyin');
  assert.equal(it.url, 'https://www.douyin.com/video/7687122177283362048');
  assert.equal(it.type, 'video');
  assert.equal(it.durationSec, 9, '9000 毫秒 → 9 秒');
  assert.equal(it.title, '手串这样戴才显贵', '标题去掉话题标签');
  assert.deepEqual(it.tags, ['#水晶', '#手串']);
  assert.deepEqual(it.stats, { likes: 378676, comments: 12908, shares: 148877, collects: 60892, plays: null, reposts: 0 });
  assert.equal(it.author.nickname, '山取');
  assert.equal(it.author.uniqueId, '32277111101');
  assert.equal(it.author.followers, 8492177);
  assert.equal(it.author.avatar, 'https://p3.test/avatar.jpg');
  assert.equal(it.cover, 'https://p3.test/cover.jpg');
  assert.equal(it.isCommerce, true);
  assert.deepEqual(it.commentKeywords, ['终于', '链接', '好看']);
  assert.match(it.commentText, /链接/);
  assert.equal(it.createTime, Math.floor(Date.UTC(2026, 8, 19, 8, 0, 32) / 1000), '北京时间 16:00:32');
  // 时长兜底
  assert.equal(toSeconds(9000), 9);
  assert.equal(toSeconds(15500), 15.5);
  assert.equal(toSeconds(12), 12, '小于 1000 按秒');
  assert.equal(toSeconds(null), null);
  assert.equal(toSeconds('None'), null);
  assert.equal(toUnix('2026-01-01 08:00:00'), Math.floor(Date.UTC(2026, 0, 1, 0, 0, 0) / 1000));
  // 广域库：没有 workId，从 opusUrl 里抠
  assert.equal(workIdOf({ opusUrl: 'https://www.douyin.com/video/7600000000000000001' }), '7600000000000000001');
  assert.equal(mapItem({ title: '没有 ID' }), null);
});

test('图文过滤：61 / "61" / 图文 / image / 带图片列表都算图文，视频统一成 video', () => {
  for (const t of [61, '61', '图文', 'image', 'IMAGE']) assert.equal(isImagePost({ workType: t }), true, String(t));
  assert.equal(isImagePost({ imageUrlList: ['a.jpg'] }), true);
  for (const t of ['视频', 'video', 0, '4', undefined]) assert.equal(isImagePost({ workType: t }), false, String(t));
  assert.equal(mapItem(row('7600000000000000002', { workType: 61 })).type, 'image');
  assert.equal(mapItem(row('7600000000000000003', { workType: '视频' })).type, 'video');
});

test('搜索：优质库接口、X-API-KEY 鉴权、过滤图文；翻页 offset+20；排序/时间筛选重新搜；时长筛选本地不花钱', async () => {
  const f = fakeFetch((url, body) => {
    const base = Number(body.offset || 0);
    const id = (n) => String(7600000000000000000n + BigInt(n + base));
    return ok({ hasMore: 1, total: 99, list: [row(id(100), { duration: 20000 }), row(id(200), { workType: '图文' }), row(id(300), { duration: 90000 })] });
  });
  const rf = makeRedfox(cfgOf(), { fetchImpl: f, nowMs: () => Date.UTC(2026, 11, 13, 4) });
  assert.equal(rf.enabled, true);
  const begin = await rf.call('job1', 'find.begin', {});
  assert.equal(begin.provider, 'redfox');
  const s1 = await rf.call('job1', 'platform.search', { keyword: '手串' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://redfox.test' + SEARCH_PATH.quality);
  assert.equal(f.calls[0].method, 'POST');
  assert.equal(f.calls[0].headers['X-API-KEY'], FAKE_KEY);
  assert.deepEqual(f.calls[0].body, { keyword: '手串', offset: 0, sortType: '_0' });
  assert.equal(s1.items.length, 2, '图文被过滤');
  assert.equal(s1.filteredImagePosts, 1);
  assert.ok(s1.items.every((x) => x.type === 'video'));
  const s2 = await rf.call('job1', 'platform.nextPage', {});
  assert.equal(f.calls[1].body.offset, 20);
  assert.equal(s2.items.length, 2);
  const s3 = await rf.call('job1', 'platform.sort', { mode: 'most_liked' });
  assert.equal(f.calls[2].body.sortType, '_4');
  assert.equal(f.calls[2].body.offset, 0, '换排序回到第一页');
  assert.equal(s3.ok, true);
  await rf.call('job1', 'platform.sort', { mode: 'latest' });
  assert.equal(f.calls[3].body.sortType, '_2');
  await rf.call('job1', 'platform.filterTime', { range: 'week' });
  assert.equal(f.calls[4].body.startDate, '2026-12-06');
  assert.equal(f.calls[4].body.endDate, '2026-12-13');
  const n = f.calls.length;
  const d = await rf.call('job1', 'platform.filterDuration', { range: 'under_1m' });
  assert.equal(f.calls.length, n, '时长筛选不再调接口');
  assert.ok(d.items.length >= 1 && d.items.every((x) => x.durationSec <= 60));
  assert.deepEqual(filterDuration([{ durationSec: 30 }, { durationSec: 120 }], '1m_5m'), [{ durationSec: 120 }]);
  // 详情 / 评论：用已拿到的数据，不花钱
  const id = s1.items[0].id;
  const det = await rf.call('job1', 'platform.openDetail', { id });
  assert.equal(det.id, id); assert.equal(det.detailRead, true); assert.equal(det.durationSec, 20);
  const cm = await rf.call('job1', 'platform.readComments', { id });
  assert.equal(cm.commentsRead, true); assert.match(cm.commentText, /评论区高频词/);
  assert.equal(f.calls.length, n, '详情和评论都不调接口');
  // 不支持的取值：ok:false（find.js 会提示 AI 换动作）
  assert.equal((await rf.call('job1', 'platform.sort', { mode: 'xx' })).ok, false);
  await rf.call('job1', 'find.end', {});
  assert.equal(rf._sessions.has('job1'), false);
  // 进程重启后接着翻页：find.js 会把当前词带过来
  await rf.call('job2', 'platform.nextPage', { keyword: '手串' });
  assert.equal(f.calls.at(-1).body.keyword, '手串');
});

test('广域库：pageNum/pageSize 翻页，没有 workId 时从 opusUrl 取 ID', async () => {
  const f = fakeFetch(() => ok({ total: 1, list: [{ opusUrl: 'https://www.douyin.com/video/7611111111111111111', duration: 15000, likeCount: 5, authorName: '甲', authorUniqueId: 'jia', tagList: ['手串'] }] }));
  const rf = makeRedfox(cfgOf({ searchPool: 'broad' }), { fetchImpl: f });
  const r = await rf.call('b', 'platform.search', { keyword: '手串' });
  assert.equal(f.calls[0].url, 'https://redfox.test' + SEARCH_PATH.broad);
  assert.deepEqual(f.calls[0].body, { keyword: '手串', pageNum: 1, pageSize: 20 });
  assert.equal(r.items[0].id, '7611111111111111111');
  assert.equal(r.items[0].durationSec, 15);
  assert.equal(r.items[0].author.uniqueId, 'jia');
});

test('报错不带密钥；没配密钥时不启用', async () => {
  const f = fakeFetch(() => json({ code: 4001, msg: 'API Key 无效' }, 401));
  const rf = makeRedfox(cfgOf(), { fetchImpl: f });
  await assert.rejects(rf.call('e', 'platform.search', { keyword: '手串' }), (e) => { assert.ok(!String(e.message).includes(FAKE_KEY)); assert.equal(e.code, 'PROVIDER_CONFIG'); return true; });
  assert.equal(makeRedfox({ benchmark: { provider: 'redfox' }, redfox: { apiKey: '' } }).enabled, false);
  assert.equal(makeRedfox({ benchmark: { provider: 'client' }, redfox: { apiKey: FAKE_KEY } }).enabled, false);
});

test('红狐条目和 mergeItems / benchmark_memory 去重完全兼容（同一 ID 只算一次，7 天内生成过的不再出现）', async () => {
  const items = [mapItem(row('7600000000000000501')), mapItem(row('7600000000000000502')), mapItem(row('7600000000000000503', { workType: '61' }))];
  const st = { candidates: [] };
  assert.equal(mergeItems(st, items, new Set(['7600000000000000502'])), 1, '图文 + 7 天内生成过的都被挡掉');
  assert.deepEqual(st.candidates.map((c) => c.id), ['7600000000000000501']);
  assert.equal(mergeItems(st, [mapItem(row('7600000000000000501', { likeCount: 1 }))], new Set()), 0, '同一条视频不重复计数');
  assert.equal(st.candidates[0].stats.likes, 1, '但数据会更新');
  // memoryIds 用的就是作品 ID：和客户端抓回来的 ID 同一个口径
  const rows = [{ item_id: '7600000000000000502' }];
  const db = { all: () => rows };
  assert.deepEqual([...memoryIds(db, 'acc', 'generated')], ['7600000000000000502']);
});

function fakeMedia({ width = 2160, height = 3840, codec = 'hevc', bitrate = 12e6, ffmpegFails = false } = {}) {
  const calls = { ffmpeg: [], probe: 0, frame: 0 };
  return {
    calls,
    async probe(file) { calls.probe++; return /source\.mp4$/.test(file) ? { width: 1080, height: 1920, codec: 'h264', duration: 9, bitrate: 3e6 } : { width, height, codec, duration: 9, bitrate }; },
    async ffmpeg(args) { calls.ffmpeg.push(args); if (ffmpegFails) throw new Error('无法启动 ffmpeg'); writeFileSync(args.at(-1), Buffer.from('transcoded')); return {}; },
    async extractFrame(file, t, out) { calls.frame++; writeFileSync(out, Buffer.from('frame')); return out; },
  };
}
function fakeStorage() {
  const puts = {};
  return { puts, async put(key, src) { puts[key] = Buffer.isBuffer(src) ? src : readFileSync(src); return { key }; } };
}
const dlFetch = ({ videoOk = true, coverOk = true } = {}) => fakeFetch((url, body) => {
  if (url.endsWith(DOWNLOAD_PATH)) return ok({ title: '#沐野 #水晶手串', cover: 'https://cdn.test/cover.jpg', videoUrl: 'https://cdn.test/v.mp4', resources: [{ type: 'video', downloadUrl: 'https://cdn.test/v.mp4' }] });
  if (url === 'https://cdn.test/v.mp4') return videoOk ? new Response(Buffer.from('raw-video-bytes')) : new Response('x', { status: 403 });
  if (url === 'https://cdn.test/cover.jpg') return coverOk ? new Response(Buffer.from('cover-bytes')) : new Response('x', { status: 404 });
  throw new Error('unexpected ' + url);
});

test('无水印下载：4K / HEVC 自动转 1080p H.264，上传 source.mp4 + cover.jpg，清理临时文件', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'lj-rf-'));
  const f = dlFetch(), media = fakeMedia(), storage = fakeStorage();
  const rf = makeRedfox(cfgOf(), { fetchImpl: f, media, tmpRoot });
  const item = { id: '7600000000000000601', url: 'https://www.douyin.com/video/7600000000000000601', shareUrl: 'https://www.iesdouyin.com/share/video/7600000000000000601' };
  const r = await rf.downloadToStorage(item, 'acc/a/proj/p/bm_7600000000000000601', storage);
  const dl = f.calls.find((c) => c.url.endsWith(DOWNLOAD_PATH));
  assert.equal(dl.headers['X-API-KEY'], FAKE_KEY);
  assert.equal(dl.body.url, item.shareUrl);
  assert.equal(r.key, 'acc/a/proj/p/bm_7600000000000000601/source.mp4');
  assert.equal(r.coverKey, 'acc/a/proj/p/bm_7600000000000000601/cover.jpg');
  assert.equal(r.transcoded, true);
  assert.equal(media.calls.ffmpeg.length, 1);
  const args = media.calls.ffmpeg[0];
  for (const a of ['libx264', 'aac', '+faststart']) assert.ok(args.includes(a), a);
  assert.ok(args.some((a) => /min\(1920/.test(a)), '长边压到 1920');
  assert.equal(storage.puts[r.key].toString(), 'transcoded');
  assert.equal(storage.puts[r.coverKey].toString(), 'cover-bytes');
  assert.equal(r.meta.height, 1920);
  assert.equal(r.item.cover, 'https://cdn.test/cover.jpg');
  assert.deepEqual(readdirSync(tmpRoot), [], '临时目录清干净了');
});

test('无水印下载：1080p H.264 不转码；没 ffmpeg / 转码失败回退原文件；封面拿不到就抽一帧', async () => {
  const s1 = fakeStorage(), m1 = fakeMedia({ width: 1080, height: 1920, codec: 'h264', bitrate: 2e6 });
  const r1 = await makeRedfox(cfgOf(), { fetchImpl: dlFetch(), media: m1, tmpRoot: mkdtempSync(join(tmpdir(), 'lj-rf-')) }).downloadToStorage({ id: '7600000000000000701' }, 'pre', s1);
  assert.equal(r1.transcoded, false); assert.equal(m1.calls.ffmpeg.length, 0);
  assert.equal(s1.puts['pre/source.mp4'].toString(), 'raw-video-bytes');
  const s2 = fakeStorage(), m2 = fakeMedia({ ffmpegFails: true });
  const r2 = await makeRedfox(cfgOf(), { fetchImpl: dlFetch({ coverOk: false }), media: m2, tmpRoot: mkdtempSync(join(tmpdir(), 'lj-rf-')) }).downloadToStorage({ id: '7600000000000000702' }, 'pre', s2);
  assert.equal(r2.transcoded, false, '转码失败优雅回退');
  assert.equal(s2.puts['pre/source.mp4'].toString(), 'raw-video-bytes');
  assert.equal(m2.calls.frame, 1, '封面下载失败 → 从视频抽一帧');
  assert.equal(s2.puts['pre/cover.jpg'].toString(), 'frame');
  // 直链下载失败：明确报错
  await assert.rejects(makeRedfox(cfgOf(), { fetchImpl: dlFetch({ videoOk: false }), media: fakeMedia(), tmpRoot: mkdtempSync(join(tmpdir(), 'lj-rf-')) }).downloadToStorage({ id: '7600000000000000703' }, 'pre', fakeStorage()), /原视频下载失败/);
});

test('无水印下载（真 ffmpeg）：竖屏超高清真的会被压到长边 1920 的 H.264', async () => {
  const { synthVideo, probe } = await import('@lj/media');
  const dir = mkdtempSync(join(tmpdir(), 'lj-rf-real-'));
  const src = await synthVideo(join(dir, 'big.mp4'), { scenes: [{ dur: 1, color: 'gray' }], width: 1088, height: 2400, audio: 'tone' });
  const bytes = readFileSync(src);
  const f = fakeFetch((url) => url.endsWith(DOWNLOAD_PATH) ? ok({ videoUrl: 'https://cdn.test/v.mp4' }) : new Response(bytes));
  const storage = { puts: {}, async put(key, file) { const out = join(dir, key.split('/').pop()); writeFileSync(out, Buffer.isBuffer(file) ? file : readFileSync(file)); this.puts[key] = out; } };
  const r = await makeRedfox(cfgOf(), { fetchImpl: f, tmpRoot: dir }).downloadToStorage({ id: '7600000000000000801' }, 'pre', storage);
  assert.equal(r.transcoded, true);
  const m = await probe(storage.puts['pre/source.mp4']);
  assert.equal(m.height, 1920); assert.equal(m.codec, 'h264'); assert.ok(m.hasAudio);
  assert.ok(storage.puts['pre/cover.jpg'] && existsSync(storage.puts['pre/cover.jpg']), '封面从视频里抽了一帧');
});

test('配置：.env 里「KEY=   # 说明」只有注释的行按空值处理（FFMPEG_PATH 不会变成一串注释）', () => {
  assert.deepEqual(parseDotEnvLine('FFMPEG_PATH=                               # 留空用 ffmpeg-static 自带的'), ['FFMPEG_PATH', '']);
  assert.deepEqual(parseDotEnvLine('FFPROBE_PATH='), ['FFPROBE_PATH', '']);
  assert.deepEqual(parseDotEnvLine('PORT=8810   # 端口'), ['PORT', '8810']);
  assert.deepEqual(parseDotEnvLine('APP_SECRET=ab#cd'), ['APP_SECRET', 'ab#cd'], '值中间的 # 不当注释');
  assert.deepEqual(parseDotEnvLine('NAME="a b"'), ['NAME', 'a b']);
  assert.equal(parseDotEnvLine('# PORT=1'), null);
  assert.equal(parseDotEnvLine(''), null);
});

test('配置：BENCHMARK_PROVIDER / REDFOX_*；douyinLoginRequired', () => {
  const KEYS = ['LJ_SKIP_DOTENV', 'DATA_DIR', 'APP_SECRET', 'PROVIDER_MODE', 'BENCHMARK_PROVIDER', 'REDFOX_API_KEY', 'REDFOX_BASE_URL', 'REDFOX_SEARCH_POOL'];
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  const run = (env) => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, { LJ_SKIP_DOTENV: '1', DATA_DIR: mkdtempSync(join(tmpdir(), 'lj-rfc-')), APP_SECRET: 's' }, env); return loadConfig(); };
  try {
    let c = run({ PROVIDER_MODE: 'real', REDFOX_API_KEY: FAKE_KEY });
    assert.equal(c.benchmark.provider, 'redfox', '真实模式配了密钥默认 redfox');
    assert.equal(c.redfox.baseUrl, 'https://redfox.hk'); assert.equal(c.redfox.searchPool, 'quality');
    assert.equal(douyinLoginRequired(c), false);
    assert.equal(run({ PROVIDER_MODE: 'real', REDFOX_API_KEY: FAKE_KEY, BENCHMARK_PROVIDER: 'client' }).benchmark.provider, 'client');
    assert.equal(run({ PROVIDER_MODE: 'real' }).benchmark.provider, 'client', '没密钥用客户端');
    assert.equal(run({ PROVIDER_MODE: 'real', BENCHMARK_PROVIDER: 'redfox' }).benchmark.provider, 'client', '写了 redfox 但没密钥也只能用客户端');
    assert.equal(run({ PROVIDER_MODE: 'mock', REDFOX_API_KEY: FAKE_KEY }).benchmark.provider, 'client', 'mock 不默认联网');
    assert.equal(run({ PROVIDER_MODE: 'mock', REDFOX_API_KEY: FAKE_KEY, BENCHMARK_PROVIDER: 'redfox' }).benchmark.provider, 'redfox');
    assert.equal(run({ REDFOX_SEARCH_POOL: 'broad' }).redfox.searchPool, 'broad');
    assert.equal(douyinLoginRequired(run({})), true);
  } finally { for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
});

async function boot(tag, overrides = {}) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-rf' + tag + '-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  delete process.env.BENCHMARK_PROVIDER;
  const { createApp } = await import('../src/app.js');
  return createApp(overrides, { startWorker: false });
}
const T = Date.now();
const seed = (db, acc, pid, state = 'finding') => {
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", acc, acc + '@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['珠宝玉石']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", pid, acc, pid, '珠宝玉石', '自然流', '', 'douyin', 'benchmarks', 0, '{}', state, T, T);
};

test('接口：红狐开着时 /api/health、/api/meta、/api/me 透出 benchmarkProvider=redfox、douyinLoginRequired=false；找对标不要求客户端在线', async () => {
  const app = await boot('a', { ...cfgOf(), embeddedMockClient: false });
  const { db, auth, services: S } = app.ctx;
  assert.equal(S.useRedfox('douyin'), true);
  const h = (await app.inject({ method: 'GET', url: '/api/health' })).json();
  assert.equal(h.benchmarkProvider, 'redfox'); assert.equal(h.douyinLoginRequired, false);
  assert.ok(!JSON.stringify(h).includes(FAKE_KEY));
  const m = (await app.inject({ method: 'GET', url: '/api/meta' })).json();
  assert.equal(m.benchmarkProvider, 'redfox'); assert.equal(m.douyinLoginRequired, false);
  assert.ok(!JSON.stringify(m).includes(FAKE_KEY), 'meta 里绝不出现密钥');
  seed(db, 'acc_rf', 'prj_rf', 'choosing');
  S.updateProject('prj_rf', { keywords: [{ text: '手串' }] });
  const token = auth.createSession('acc_rf');
  const me = (await app.inject({ method: 'GET', url: '/api/me', headers: { authorization: 'Bearer ' + token } })).json();
  assert.equal(me.douyinLoginRequired, false);
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_rf/find', headers: { authorization: 'Bearer ' + token }, payload: {} });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.json().job, '客户端没在线也能开始找');
  await app.close();
});

test('接口：默认（客户端通道）照旧要求客户端在线，douyinLoginRequired=true', async () => {
  const app = await boot('b');
  const { db, auth, services: S } = app.ctx;
  assert.equal(S.useRedfox('douyin'), false);
  const m = (await app.inject({ method: 'GET', url: '/api/meta' })).json();
  assert.equal(m.benchmarkProvider, 'client'); assert.equal(m.douyinLoginRequired, true);
  seed(db, 'acc_cl', 'prj_cl', 'choosing');
  S.updateProject('prj_cl', { keywords: [{ text: '手串' }] });
  const token = auth.createSession('acc_cl');
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_cl/find', headers: { authorization: 'Bearer ' + token }, payload: {} });
  assert.notEqual(r.statusCode, 200);
  assert.match(r.body, /客户端/);
  await app.close();
});

test('find.js：抖音 + 红狐 → 服务端直连搜索，不走 bridge；关键词记忆、去重、两轮评审、展示记忆照常', async () => {
  const app = await boot('c', cfgOf());
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { findHandler } = await import('../src/pipeline/find.js');
  seed(db, 'acc_f', 'prj_f');
  S.updateProject('prj_f', { keywords: [{ text: '手串' }, { text: '水晶手链' }] });
  // 7 天内生成过的这一条不该再出现
  db.run('INSERT INTO benchmark_memory(account_id,platform,item_id,kind,title,created_at) VALUES(?,?,?,?,?,?)', 'acc_f', 'douyin', '7600000000000009001', 'generated', '老的', T);
  let bridgeCalls = 0;
  S.bridge.call = async () => { bridgeCalls++; throw new Error('不该调客户端'); };
  const f = fakeFetch((url, body) => {
    const k = body.keyword === '手串' ? 1 : 2;
    const o = Number(body.offset || 0) / 20;
    const ids = [1, 2, 3, 4, 5].map((i) => String(7600000000000000000n + BigInt(k * 1000 + o * 100 + i)));
    if (k === 1 && o === 0) ids.push('7600000000000009001');
    if (k === 2) ids.push(String(7600000000000000000n + 1001n)); // 第二个词又搜到第一个词的同一条
    return ok({ hasMore: 1, total: 50, list: ids.map((id, i) => row(id, { likeCount: 100000 - i * 1000 - k, duration: 15000 + i * 1000 })).concat([row('7600000000000008888', { workType: '61' })]) });
  });
  S.redfox = makeRedfox(cfgOf(), { fetchImpl: f });
  const job = queue.enqueue({ type: 'find_benchmarks', accountId: 'acc_f', projectId: 'prj_f', payload: { projectId: 'prj_f' } });
  const out = await findHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.equal(bridgeCalls, 0, '一次都没调客户端');
  assert.ok(f.calls.length >= 2, '搜索走了红狐');
  assert.ok(f.calls.every((c) => c.headers['X-API-KEY'] === FAKE_KEY));
  assert.ok(out.count >= 1, JSON.stringify(out));
  const bms = db.all("SELECT item_id, item FROM benchmarks WHERE project_id='prj_f' AND status='candidate'");
  assert.ok(bms.length >= 1);
  const ids = bms.map((b) => b.item_id);
  assert.equal(new Set(ids).size, ids.length, '没有重复');
  assert.ok(!ids.includes('7600000000000009001'), '7 天内生成过的被挡掉');
  assert.ok(!ids.includes('7600000000000008888'), '图文被过滤');
  const it = JSON.parse(bms[0].item);
  assert.equal(it.source, 'redfox'); assert.equal(it.type, 'video'); assert.ok(it.durationSec >= 15 && it.durationSec < 30);
  const kw = db.all("SELECT * FROM keyword_memory WHERE account_id='acc_f'");
  assert.ok(kw.length >= 1, '用过的关键词记住了');
  const shown = db.all("SELECT item_id FROM benchmark_memory WHERE account_id='acc_f' AND kind='shown'").map((r) => r.item_id);
  assert.deepEqual(new Set(shown), new Set(ids), '展示记忆写进去了');
  assert.equal(S.redfox._sessions.size, 0, '找完会话清掉');
  await app.close();
});

test('fetch-source：红狐开着 → 服务端无水印下载直传存储，不走客户端；失败且客户端不在线给出明确报错', async () => {
  const app = await boot('d', cfgOf());
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { fetchSourceHandler } = await import('../src/pipeline/fetch-source.js');
  seed(db, 'acc_d', 'prj_d', 'ready');
  db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'bm_d', 'prj_d', 'acc_d', 'douyin', '7600000000000000901', JSON.stringify({ id: '7600000000000000901', platform: 'douyin', title: '原标题', url: 'https://www.douyin.com/video/7600000000000000901' }), 'selected', T);
  let bridgeCalls = 0;
  S.bridge.call = async () => { bridgeCalls++; throw new Error('不该调客户端'); };
  const media = fakeMedia({ width: 1080, height: 1920, codec: 'h264', bitrate: 1e6 });
  S.redfox = makeRedfox(cfgOf(), { fetchImpl: dlFetch(), media });
  const job = queue.enqueue({ type: 'fetch_source', accountId: 'acc_d', projectId: 'prj_d', payload: { projectId: 'prj_d', benchmarkId: 'bm_d' } });
  const r = await fetchSourceHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.equal(bridgeCalls, 0);
  assert.equal(r.saved.key, 'acc/acc_d/proj/prj_d/bm_7600000000000000901/source.mp4');
  assert.equal(r.saved.coverKey, 'acc/acc_d/proj/prj_d/bm_7600000000000000901/cover.jpg');
  assert.ok(await S.storage.exists(r.saved.key), '真的存进 storage 了');
  const item = JSON.parse(db.get("SELECT item FROM benchmarks WHERE id='bm_d'").item);
  assert.equal(item.saved.key, r.saved.key); assert.equal(item.saved.via, 'redfox');
  // 失败 + 客户端不在线 → 记失败、明确报错（不卡 60 秒等客户端）
  db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,status,created_at) VALUES(?,?,?,?,?,?,?,?)', 'bm_e', 'prj_d', 'acc_d', 'douyin', '7600000000000000902', JSON.stringify({ id: '7600000000000000902', platform: 'douyin' }), 'candidate', T);
  S.redfox = makeRedfox(cfgOf(), { fetchImpl: dlFetch({ videoOk: false }), media });
  const job2 = queue.enqueue({ type: 'fetch_source', accountId: 'acc_d', projectId: 'prj_d', payload: { projectId: 'prj_d', benchmarkId: 'bm_e' } });
  await assert.rejects(fetchSourceHandler(S).run(makeContext(queue, queue.get(job2.id))), /开始做时会再试一次/);
  assert.equal(bridgeCalls, 0);
  assert.equal(JSON.parse(db.get("SELECT item FROM benchmarks WHERE id='bm_e'").item).saved.failed, true);
  await app.close();
});

test('前端：红狐开着（douyinLoginRequired=false）点找爆款不弹扫码；扫码弹窗打开就自动拉起登录页', () => {
  const rd = (f) => readFileSync(new URL('../../web/src/' + f, import.meta.url), 'utf8');
  const home = rd('pages/Home.jsx');
  assert.match(home, /douyinLoginRequired !== false/);
  assert.match(home, /if \(needDy && !hasDy\)/);
  const modal = rd('components/ConnectDouyinModal.jsx');
  assert.match(modal, /autoStarted\.current = true;\s*start\(\);/, '打开就自动 start()');
  assert.ok(!/\{!native && !login && <div/.test(modal), '客户端里也有手动重试按钮');
  assert.match(rd('components/Shell.jsx'), /douyinLoginRequired === false/);
  assert.match(rd('pages/work/Find.jsx'), /douyinLoginRequired !== false/);
});
