// D97：产品可以上传视频，系统自动截出几张清楚、角度不同的产品图
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { synthVideo, pickFrames, probe } from '@lj/media';

// 4 个「角度」：每个 2 秒，颜色和产品框位置都不一样；中间夹一段全黑（不该被选）
const scenes = [
  { dur: 2, color: 'white', product: 'red', text: 'A' },
  { dur: 2, color: 'skyblue', product: 'blue', text: 'B' },
  { dur: 1, color: 'black' },
  { dur: 2, color: 'orange', product: 'green', text: 'C' },
  { dur: 2, color: 'pink', product: 'purple', text: 'D' },
];

test('PV-1 pickFrames：每段挑一张，角度不同、不要全黑、按时间先后、是原分辨率的图', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-pv1-'));
  const v = await synthVideo(join(dir, 'prod.mp4'), { scenes, width: 720, height: 1280, fps: 24, audio: 'none' });
  const frames = await pickFrames(v, join(dir, 'out'), { count: 6, width: 720 });
  assert.ok(frames.length >= 3 && frames.length <= 6, `截出 ${frames.length} 张`);
  for (let i = 1; i < frames.length; i++) assert.ok(frames[i].t > frames[i - 1].t, '按时间先后');
  assert.ok(frames.every((f) => !(f.t >= 4 && f.t < 5)), '全黑的那段不选');
  const info = await probe(frames[0].file);
  assert.equal(info.width, 720);
});

test('PV-2 静止不动的视频：只出 1~2 张（太像的不重复截）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-pv2-'));
  const v = await synthVideo(join(dir, 'still.mp4'), { scenes: [{ dur: 6, color: 'white', product: 'red', text: 'A' }], width: 360, height: 640, fps: 24, audio: 'none' });
  const frames = await pickFrames(v, join(dir, 'out'), { count: 6, width: 360 });
  assert.ok(frames.length >= 1 && frames.length <= 2, `截出 ${frames.length} 张`);
});

test('PV-3 上传接口：kind=product 传视频 → 返回截出来的产品图（视频本身存成 product_video，不混进产品图）', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-pv3-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const dir = mkdtempSync(join(tmpdir(), 'lj-pv3v-'));
  const v = await synthVideo(join(dir, 'prod.mp4'), { scenes, width: 720, height: 1280, fps: 24, audio: 'none' });
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_pv', 'pv@example.com', '店', 'x', 'merchant', 100000, Date.now());
  const token = auth.createSession('acc_pv');
  const B = '----ljpv' + Date.now();
  const head = [
    `--${B}\r\nContent-Disposition: form-data; name="rights"\r\n\r\ntrue\r\n`,
    `--${B}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nproduct\r\n`,
    `--${B}\r\nContent-Disposition: form-data; name="file"; filename="手镯.mp4"\r\nContent-Type: video/mp4\r\n\r\n`,
  ].join('');
  const payload = Buffer.concat([Buffer.from(head), readFileSync(v), Buffer.from(`\r\n--${B}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url: '/api/assets', headers: { cookie: `lj_session=${token}`, 'content-type': `multipart/form-data; boundary=${B}` }, payload });
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.ok(body.assets.length >= 3, `返回 ${body.assets.length} 张图`);
  for (const x of body.assets) {
    const row = db.get('SELECT kind, mime, meta FROM assets WHERE id=?', x.id);
    assert.equal(row.kind, 'product');
    assert.equal(row.mime, 'image/jpeg');
    assert.ok(JSON.parse(row.meta).fromVideo, '记下是从哪段视频截的');
  }
  const vid = db.get("SELECT id FROM assets WHERE account_id='acc_pv' AND kind='product_video'");
  assert.ok(vid, '视频本身存成 product_video');
  assert.ok(Object.values(body.tips).flat().some((t) => /截了 \d+ 张/.test(t)), '提示截了几张');
  // 截出来的图能直接建产品
  const pr = await app.inject({ method: 'POST', url: '/api/products', headers: { cookie: `lj_session=${token}` }, payload: { name: '手镯', assetIds: body.assets.map((x) => x.id) } });
  assert.equal(pr.statusCode, 200, pr.body);
  assert.equal(JSON.parse(db.get('SELECT asset_ids FROM products WHERE account_id=?', 'acc_pv').asset_ids).length, body.assets.length);
  // 不是图片也不是视频：照旧拒收
  const bad = Buffer.concat([Buffer.from(head.replace('video/mp4', 'application/pdf').replace('手镯.mp4', 'a.pdf')), Buffer.from('%PDF'), Buffer.from(`\r\n--${B}--\r\n`)]);
  const r2 = await app.inject({ method: 'POST', url: '/api/assets', headers: { cookie: `lj_session=${token}`, 'content-type': `multipart/form-data; boundary=${B}` }, payload: bad });
  assert.equal(r2.statusCode, 400);
  await app.close();
});
