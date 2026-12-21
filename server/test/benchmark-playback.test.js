// 站内播放对标视频：找完对标后台预取原片 + 封面 → projectView 直接给可播放的 url / coverUrl；详情页与列表在站内播放。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function boot(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-play' + tag + '-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  delete process.env.BENCHMARK_PROVIDER;
  const { createApp } = await import('../src/app.js');
  return createApp({}, { startWorker: false });
}
const T = Date.now();
function seed(db, acc, pid, state = 'choosing') {
  db.run('INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)', acc, acc + '@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['珠宝玉石']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    pid, acc, pid, '珠宝玉石', '自然流', '', 'douyin', 'benchmarks', 0, '{}', state, T, T);
}
function seedBm(db, id, pid, acc, item, platform = 'douyin', status = 'candidate') {
  db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, pid, acc, platform, item.id || id, JSON.stringify(item), 1, '', '{}', status, T);
}
function fakeRedfox(S, { fail = false } = {}) {
  const calls = [];
  S.redfox = {
    async downloadToStorage(item, prefix, storage) {
      calls.push({ item, prefix });
      if (fail) throw new Error('原视频下载失败：HTTP 403');
      await storage.put(prefix + '/source.mp4', Buffer.from('video-bytes'), { contentType: 'video/mp4' });
      await storage.put(prefix + '/cover.jpg', Buffer.from('cover-bytes'), { contentType: 'image/jpeg' });
      return { key: prefix + '/source.mp4', coverKey: prefix + '/cover.jpg', item: { author: { nickname: '原作者' } }, transcoded: false };
    },
  };
  S.useRedfox = () => true;
  return calls;
}

test('预取：后台把原视频 + 封面转存，projectView 返回站内可播的 saved.url / saved.coverUrl；同一 benchmark 不重复排队', async () => {
  const app = await boot('a');
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { prefetchBenchmarkHandler } = await import('../src/pipeline/fetch-source.js');
  const { projectView } = await import('../src/routes/index.js');
  seed(db, 'acc_p', 'prj_p');
  seedBm(db, 'bm_p', 'prj_p', 'acc_p', { id: 'v_p', platform: 'douyin', title: '原标题', url: 'https://www.douyin.com/video/v_p', cover: 'https://p3.test/expired-cover.jpg' });
  const calls = fakeRedfox(S);

  const job = S.flow.prefetchBenchmark('prj_p', 'bm_p');
  assert.equal(job.type, 'prefetch_benchmark');
  assert.equal(S.flow.prefetchMissing('prj_p'), 0, '已有进行中的预取，不重复排队');
  const out = await prefetchBenchmarkHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.ok(out.saved?.key, '返回保存好的 key');
  assert.equal(calls.length, 1);

  const it = JSON.parse(db.get('SELECT item FROM benchmarks WHERE id=?', 'bm_p').item);
  assert.equal(it.saved.key, 'acc/acc_p/proj/prj_p/bm_v_p/source.mp4');
  assert.equal(it.saved.coverKey, 'acc/acc_p/proj/prj_p/bm_v_p/cover.jpg');
  assert.equal(it.saved.via, 'redfox');
  assert.equal(it.author.nickname, '原作者', '转存时带回的作品信息合并进 item');

  const pv = await projectView(S, 'prj_p');
  const bm = pv.benchmarks.find((b) => b.id === 'bm_p');
  assert.equal(bm.saved.status, 'ready');
  assert.match(bm.saved.url, /\/files\/.*source\.mp4/);
  assert.match(bm.saved.coverUrl, /\/files\/.*cover\.jpg/);
  assert.equal(S.flow.prefetchMissing('prj_p'), 0, '已存好的不再排');
  await app.close();
});

test('预取失败：不抛成客户失败任务，只记 saved.failed；之后不自动重试，手动 fetch_source 仍可再试', async () => {
  const app = await boot('b');
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { prefetchBenchmarkHandler } = await import('../src/pipeline/fetch-source.js');
  const { projectView } = await import('../src/routes/index.js');
  seed(db, 'acc_f', 'prj_f');
  seedBm(db, 'bm_f', 'prj_f', 'acc_f', { id: 'v_f', platform: 'douyin', title: '失败示例' });
  fakeRedfox(S, { fail: true });

  const job = S.flow.prefetchBenchmark('prj_f', 'bm_f');
  const out = await prefetchBenchmarkHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.deepEqual(out, { failed: true });
  const it = JSON.parse(db.get('SELECT item FROM benchmarks WHERE id=?', 'bm_f').item);
  assert.equal(it.saved.failed, true);
  assert.equal(it.saved.tries, 1);
  assert.equal(it.saved.downloading, undefined, '失败后不再显示下载中');
  const bm = (await projectView(S, 'prj_f')).benchmarks.find((b) => b.id === 'bm_f');
  assert.equal(bm.saved.status, 'failed');
  assert.equal(S.flow.prefetchMissing('prj_f'), 0, '失败的不自动重试，避免死循环');
  await app.close();
});

test('预取补排：老作品未存过的只排一条；已手动上传的 sourceKey 直接当作站内可播', async () => {
  const app = await boot('c');
  const { db, services: S } = app.ctx;
  const { projectView } = await import('../src/routes/index.js');
  seed(db, 'acc_m', 'prj_m');
  seedBm(db, 'bm_old', 'prj_m', 'acc_m', { id: 'v_old', platform: 'douyin', title: '老对标' });
  seedBm(db, 'bm_up', 'prj_m', 'acc_m', { id: 'v_up', platform: 'upload', title: '上传的对标', sourceKey: 'acc/acc_m/proj/prj_m/uploads/v_up.mp4' }, 'upload');
  fakeRedfox(S);

  const pv = await projectView(S, 'prj_m');
  const up = pv.benchmarks.find((b) => b.id === 'bm_up');
  assert.equal(up.saved.status, 'ready');
  assert.match(up.saved.url, /\/files\/.*uploads\/v_up\.mp4/);
  assert.equal(S.flow.prefetchMissing('prj_m'), 1, '只给老的抖音对标排一条，上传的不排');
  assert.equal(S.flow.prefetchMissing('prj_m'), 0, '已有进行中的预取，幂等');
  await app.close();
});

test('前端：列表卡片有播放按钮和封面占位；详情页用 video 站内播放；不再只靠跳抖音', async () => {
  const { readFileSync } = await import('node:fs');
  const rd = (f) => readFileSync(new URL('../../web/src/' + f, import.meta.url), 'utf8');
  const find = rd('pages/work/Find.jsx');
  const pick = rd('pages/work/Pick.jsx');
  const kit = rd('components/kit.jsx');
  assert.match(find, /b\.saved\?\.coverUrl \|\| it\.cover/);
  assert.match(find, /onPlay=\{b\.saved\?\.url \?/);
  assert.match(find, /setPlay\(\{ id: b\.id, url: b\.saved\.url/, '点开播放时快照 url，轮询不换 src');
  assert.match(find, /<video key=\{play\.id\} className="bench-player" src=\{play\.url\}/);
  assert.match(find, /benchmarks\/prefetch/);
  assert.match(pick, /<video className="pick-video" src=\{videoUrl\}/);
  assert.match(pick, /heldRef\.current\.url/, '详情页锁定同一对标的播放地址，轮询不重载视频');
  assert.match(pick, /b\.saved\?\.coverUrl \|\| it\.cover/);
  assert.match(kit, /vf-nocover/);
  assert.match(kit, /onPlay/);
  const kitCss = rd('styles/kit.css');
  const b2Css = rd('styles/b2.css');
  assert.match(kitCss, /\.vf-nocover/);
  assert.match(b2Css, /\.bench-player/);
  assert.match(b2Css, /\.pick-video/);
  // 09b 确认要求页 / 制作页原视频位：封面也必须优先用转存封面（抖音 CDN 签名过期会 403 黑块）
  const work = rd('pages/Work.jsx');
  assert.ok((work.match(/bm\?\.saved\?\.coverUrl \|\| bm\?\.item\?\.cover/g) || []).length >= 2, 'OriginalVideo 与 Confirm 都优先用 saved.coverUrl');
  assert.match(work, /<span className="vf-nocover">封面暂时加载不出来<\/span>/);
});

test('预签名 URL 稳定化：轮询反复取同一个 key 的 url 不变，不同 key 各自签名', async () => {
  const app = await boot('d');
  const { services: S } = app.ctx;
  const a = await S.url('acc/source.mp4');
  await new Promise((r) => setTimeout(r, 1100));
  const b = await S.url('acc/source.mp4');
  assert.ok(a);
  assert.equal(a, b, '同一 key 在有效期内返回同一个 URL（前端 <video src> 不会因轮询变化而重载）');
  const c = await S.url('acc/other.mp4');
  assert.notEqual(a, c, '不同 key 各自签名');
  await app.close();
});
