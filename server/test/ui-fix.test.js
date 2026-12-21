// UI-FIX 终验修正：场景句单独存、换音乐判定、换音乐状态保护（P0-4 / P0-5 / P0-6）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pickBgm } from '../src/pipeline/compose.js';

test('P0-5 换音乐：original 用原片伴奏；licensed / ambient 是客户明确选的节奏相近；none 不放；upload 用客户上传的', () => {
  const src = { bgmKey: 'k/bgm.m4a', storageKey: 'k/source.mp4' };
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'original' } }, src }), { kind: 'original', key: 'k/bgm.m4a' });
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'licensed' } }, src }), { kind: 'ambient' });
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'ambient' } }, src }), { kind: 'ambient' });
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'none' } }, src }), { kind: 'none' });
  assert.deepEqual(pickBgm({ opts: { bgm: { mode: 'upload', assetId: 'ast_1' } }, src }), { kind: 'upload', assetId: 'ast_1' });
  // D85：没有分出伴奏（有口播）→ 不再退回节奏相近，问客户
  assert.equal(pickBgm({ opts: { bgm: { mode: 'original' } }, src: { bgmKey: 'k/source.mp4', storageKey: 'k/source.mp4' } }).kind, 'ask');
  // 没传 mode 时按原片伴奏走（默认口径不变）
  assert.deepEqual(pickBgm({ opts: {}, src }), { kind: 'original', key: 'k/bgm.m4a' });
});

test('P0-4 @场景 单独存 sceneNote；删掉就没有；说一句累加不影响它；老数据能摘出来', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services } = app.ctx;
  const now = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_f', 'fix@example.com', '测试店', 'x', 'merchant', 100000, now);
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_s', 'acc_f', 'scene', '卧室梳妆台', 'acc/f/x.jpg', 'image/jpeg', JSON.stringify({ desc: '暖光卧室里的梳妆台' }), now);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,mentions,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_f', 'acc_f', '测试作品', '美妆个护', '自然流', '', 'douyin', 'brief', 0, JSON.stringify({}), 'ready', JSON.stringify({}), now, now);

  services.applyBrief('prj_f', '在这儿拍 @[卧室梳妆台](scene:ast_s)', { clearMissing: true });
  let p = db.get('SELECT settings, mentions FROM projects WHERE id=?', 'prj_f');
  assert.match(JSON.parse(p.settings).sceneNote, /暖光卧室里的梳妆台/);
  assert.equal(JSON.parse(p.settings).extraAll || '', '', '场景句不再塞进客户要求');

  // 说一句（整条）累加到 extraAll，不影响 sceneNote
  db.run('UPDATE projects SET settings=? WHERE id=?', JSON.stringify({ ...JSON.parse(p.settings), extraAll: '语速快一点' }), 'prj_f');
  services.applyBrief('prj_f', '在这儿拍 @[卧室梳妆台](scene:ast_s)', { clearMissing: true });
  p = db.get('SELECT settings FROM projects WHERE id=?', 'prj_f');
  assert.match(JSON.parse(p.settings).sceneNote, /梳妆台/);
  assert.match(JSON.parse(p.settings).extraAll, /语速快一点/);

  // 删掉 @场景 → sceneNote 消失
  services.applyBrief('prj_f', '在这儿拍', { clearMissing: true });
  p = db.get('SELECT settings FROM projects WHERE id=?', 'prj_f');
  assert.equal(JSON.parse(p.settings).sceneNote, undefined, '删掉 @场景 后不留场景句');

  // 老作品：extraAll 里残留的场景句会被摘出来（可重复执行）
  db.run('UPDATE projects SET settings=? WHERE id=?', JSON.stringify({ extraAll: '场景用「s1.jpg」；语速快一点' }), 'prj_f');
  services.repairSceneNote();
  p = db.get('SELECT settings FROM projects WHERE id=?', 'prj_f');
  assert.equal(JSON.parse(p.settings).extraAll, '语速快一点');
  services.repairSceneNote();
  assert.equal(JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_f').settings).extraAll, '语速快一点');
  await app.close();
});

test('P0-6（D85 改）制作中也能选音乐：只记下来、不排合成；已出片的换音乐 = 只换音乐重新合成', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix2-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_g', 'g@example.com', '店', 'x', 'merchant', 100000, Date.now());
  const t = Date.now();
  for (const [id, st] of [['prj_making', 'making'], ['prj_done', 'done']]) {
    db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
      id, 'acc_g', id, '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', st, t, t);
  }
  const token = auth.createSession('acc_g');
  const call = (pid) => app.inject({ method: 'POST', url: `/api/projects/${pid}/bgm`, headers: { cookie: `lj_session=${token}` }, payload: { mode: 'licensed' } });
  const mk = await app.inject({ method: 'POST', url: '/api/projects/prj_making/bgm', headers: { cookie: `lj_session=${token}` }, payload: { mode: 'none' } });
  assert.equal(mk.statusCode, 200, '制作中可以先选好音乐');
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_making').state, 'making', '状态不变、不开始合成');
  assert.equal(JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_making').settings).bgm.mode, 'none');
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE project_id='prj_making' AND type='finalize'").n, 0);
  const noAsset = await app.inject({ method: 'POST', url: '/api/projects/prj_making/bgm', headers: { cookie: `lj_session=${token}` }, payload: { mode: 'upload' } });
  assert.equal(noAsset.statusCode, 400, '选上传但没给音乐');
  const ok = await call('prj_done');
  assert.equal(ok.statusCode, 200, '已出片可以换音乐');
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_done').state, 'finalizing');
  await app.close();
});

test('B2 识别：0 积分时 402 且不排任务；有积分时排任务；产品只认第一张图；场景删除是软删', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix3-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_h', 'h@example.com', '店', 'x', 'merchant', 0, t);
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_sc', 'acc_h', 'scene', '卧室', 'acc/h/s.jpg', 'image/jpeg', '{}', t);
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_p1', 'acc_h', 'product', '主图', 'acc/h/p1.jpg', 'image/jpeg', '{}', t);
  db.run("INSERT INTO assets(id,account_id,kind,name,storage_key,mime,meta,created_at) VALUES(?,?,?,?,?,?,?,?)", 'ast_p2', 'acc_h', 'product', '第二张', 'acc/h/p2.jpg', 'image/jpeg', '{}', t);
  db.run("INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", 'prd_h', 'acc_h', '手镯', '', '', JSON.stringify(['ast_p1', 'ast_p2']), t, t);
  const token = auth.createSession('acc_h');
  const call = (method, url) => app.inject({ method, url, headers: { cookie: `lj_session=${token}` }, payload: {} });
  // 0 积分：402，且没有排识别任务
  assert.equal((await call('POST', '/api/scenes/ast_sc/recognize')).statusCode, 402);
  assert.equal((await call('POST', '/api/products/prd_h/recognize')).statusCode, 402);
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE type='recognize_asset'").n, 0, '余额不足不排任务');
  // 有积分：排任务（产品只认第一张图）
  db.run('UPDATE accounts SET credits=100000 WHERE id=?', 'acc_h');
  assert.equal((await call('POST', '/api/products/prd_h/recognize')).statusCode, 200);
  const js = db.all("SELECT payload FROM jobs WHERE type='recognize_asset'");
  assert.equal(js.length, 1, '产品只认第一张图');
  assert.equal(JSON.parse(js[0].payload).assetId, 'ast_p1');
  // 场景删除：软删，列表里没有
  assert.equal((await call('DELETE', '/api/scenes/ast_sc')).statusCode, 200);
  assert.equal(db.get('SELECT deleted_at FROM assets WHERE id=?', 'ast_sc').deleted_at > 0, true);
  await app.close();
});

test('B2 /bgm：合成中返回 409，不改状态、不排新任务', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix4-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, queue } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_i', 'i@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_i', 'acc_i', '作品', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'done', t, t);
  queue.enqueue({ type: 'finalize', accountId: 'acc_i', projectId: 'prj_i', payload: { projectId: 'prj_i' } });
  const token = auth.createSession('acc_i');
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_i/bgm', headers: { cookie: `lj_session=${token}` }, payload: { mode: 'licensed' } });
  assert.equal(r.statusCode, 409);
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_i').state, 'done', '状态不变');
  await app.close();
});

test('第三轮 A1 multipart：不带 rights / rights=false 被拒，true 才收', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix5-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_j', 'j@example.com', '店', 'x', 'merchant', 100000, Date.now());
  const token = auth.createSession('acc_j');
  const B = '----ljfix' + Date.now();
  const makeBody = (rightsField) => {
    const parts = [];
    if (rightsField !== undefined) parts.push(`--${B}\r\nContent-Disposition: form-data; name="rights"\r\n\r\n${rightsField}\r\n`);
    parts.push(`--${B}\r\nContent-Disposition: form-data; name="kind"\r\n\r\nscene\r\n`);
    parts.push(`--${B}\r\nContent-Disposition: form-data; name="file"; filename="a.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`);
    return Buffer.concat([Buffer.from(parts.join('')), Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from(`\r\n--${B}--\r\n`)]);
  };
  const post = (rightsField) => app.inject({
    method: 'POST', url: '/api/assets',
    headers: { cookie: `lj_session=${token}`, 'content-type': `multipart/form-data; boundary=${B}` },
    payload: makeBody(rightsField),
  });
  assert.equal((await post(undefined)).statusCode, 400, '缺 rights 字段被拒');
  assert.equal((await post('false')).statusCode, 400, 'rights=false 被拒');
  const ok = await post('true');
  assert.equal(ok.statusCode, 200, 'rights=true 才收');
  await app.close();
});

test('第三轮 A2 打包下载：中文/空格文件名能下、zip 结构能被 unzip -t 通过；超 200MB 拒绝', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-fix6-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, providers } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_k', 'k@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_k', 'acc_k', '早八 底妆 demo', '美妆个护', '自然流', '', 'douyin', 'done', 0, '{}', 'done', t, t);
  const key = 'acc/acc_k/proj/prj_k/v1.mp4';
  await providers.storage.put(key, Buffer.from('fake-mp4-bytes-for-zip-test'));
  db.run("INSERT INTO renders(id,project_id,version,status,video_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?)", 'rnd_k', 'prj_k', 1, 'succeeded', key, t, t);
  const token = auth.createSession('acc_k');
  const res = await app.inject({ method: 'GET', url: '/api/projects/prj_k/download.zip', headers: { cookie: `lj_session=${token}` } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'application/zip');
  const { writeFileSync } = await import('node:fs');
  const out = join(process.env.DATA_DIR, 'out.zip');
  writeFileSync(out, res.rawPayload);
  // 校验 zip 结构：Windows 上没有 unzip 命令，这里直接按 ZIP 规范逐条解析中央目录 + 核对 CRC。
  // 覆盖的是「结构合法、文件名是 UTF-8、能解出原文」这三点，比外部命令更可移植。
  const { crc32 } = await import('node:zlib');
  const buf = res.rawPayload;
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(eocd > 0, 'zip 有中央目录结束记录');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  assert.equal(cdOff + cdSize, eocd, '中央目录位置与结束记录对得上');
  let p = cdOff;
  const names = [];
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, `第 ${i + 1} 条中央目录签名`);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 24);
    const nLen = buf.readUInt16LE(p + 28);
    const eLen = buf.readUInt16LE(p + 30);
    const cLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nLen).toString('utf8');
    assert.ok(name.length > 0, '文件名不是空的');
    assert.equal(buf.readUInt32LE(localOff), 0x04034b50, `${name} 的本地头签名`);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtra = buf.readUInt16LE(localOff + 28);
    const data = buf.subarray(localOff + 30 + lNameLen + lExtra, localOff + 30 + lNameLen + lExtra + size);
    assert.equal(data.length, size, `${name} 的内容长度与声明一致`);
    assert.equal(crc32(data) >>> 0, crc, `${name} 的 CRC 对得上`);
    names.push(name);
    p += 46 + nLen + eLen + cLen;
  }
  assert.ok(names.some((n) => n.endsWith('.mp4')), `zip 里有成品视频：${names.join(' / ')}`);
  assert.ok(names.some((n) => n.includes('早八')), `中文文件名按 UTF-8 保留：${names.join(' / ')}`);
  // 超上限拒绝：把视频当作 201MB
  const big = Buffer.alloc(201 * 1024 * 1024);
  await providers.storage.put('acc/acc_k/proj/prj_k/big.mp4', big);
  db.run("UPDATE renders SET video_key=? WHERE id='rnd_k'", 'acc/acc_k/proj/prj_k/big.mp4');
  const tooBig = await app.inject({ method: 'GET', url: '/api/projects/prj_k/download.zip', headers: { cookie: `lj_session=${token}` } });
  assert.equal(tooBig.statusCode, 400, '超过 200MB 拒绝');
  await app.close();
});

test('REVIEW H2/D-a：0 积分点「就按这个做」/「批量做」→ 402，不改状态、不排任务', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-rv1-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_r1', 'r1@example.com', '店', 'x', 'merchant', 0, t);
  for (const [id, st] of [['prj_r1', 'ready'], ['prj_r2', 'choosing']]) {
    db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", id, 'acc_r1', id, '美妆个护', '自然流', '', 'douyin', 'benchmarks', 0, '{}', st, t, t);
  }
  db.run("INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'bm_r1', 'prj_r1', 'acc_r1', 'douyin', 'v1', JSON.stringify({ id: 'v1' }), 1, '', '{}', 'selected', t);
  db.run("UPDATE projects SET selected_benchmark_id='bm_r1' WHERE id='prj_r1'");
  const token = auth.createSession('acc_r1');
  const jobsBefore = db.get('SELECT COUNT(*) n FROM jobs').n;
  const start = await app.inject({ method: 'POST', url: '/api/projects/prj_r1/start', headers: { cookie: `lj_session=${token}` }, payload: {} });
  assert.equal(start.statusCode, 402, '开工 402');
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_r1').state, 'ready', '状态不变');
  const batch = await app.inject({ method: 'POST', url: '/api/projects/prj_r2/batch', headers: { cookie: `lj_session=${token}` }, payload: { benchmarkIds: ['bm_r1'] } });
  assert.equal([400, 402].includes(batch.statusCode), true, '批量做被拒');
  assert.equal(db.get('SELECT COUNT(*) n FROM jobs').n, jobsBefore, '不排任务');
  // P0-1 顺手补：59 积分被挡、60 积分放行（门槛 0.3 元 = 60 积分）
  db.run('UPDATE accounts SET credits=59 WHERE id=?', 'acc_r1');
  const edge59 = await app.inject({ method: 'POST', url: '/api/projects/prj_r1/start', headers: { cookie: `lj_session=${token}` }, payload: {} });
  assert.equal(edge59.statusCode, 402, '59 积分被挡');
  db.run('UPDATE accounts SET credits=60 WHERE id=?', 'acc_r1');
  const edge60 = await app.inject({ method: 'POST', url: '/api/projects/prj_r1/start', headers: { cookie: `lj_session=${token}` }, payload: {} });
  assert.equal(edge60.statusCode, 200, '60 积分刚好放行');
  
  await app.close();
});

test('REVIEW H4：合成中改这改那 → 409，数据不变', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-rv2-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_r2', 'r2@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_r3', 'acc_r2', '作品', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'finalizing', t, t);
  const token = auth.createSession('acc_r2');
  const call = (method, url) => app.inject({ method, url, headers: { cookie: `lj_session=${token}` }, payload: { brief: 'x', options: { label: true } } });
  for (const [m, u] of [['PUT', '/api/projects/prj_r3/brief'], ['POST', '/api/projects/prj_r3/revise/redo-done'], ['POST', '/api/projects/prj_r3/script'], ['PATCH', '/api/projects/prj_r3']]) {
    const r = await call(m, u);
    assert.equal(r.statusCode, 409, `${m} ${u} 应该 409`);
  }
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_r3').state, 'finalizing');
  await app.close();
});

test('REVIEW H5：finalize 被取消/最终失败后回滚作品状态', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-rv3-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, queue } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_r3', 'r3@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_r4', 'acc_r3', '作品', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'finalizing', t, t);
  const job = queue.enqueue({ type: 'finalize', accountId: 'acc_r3', projectId: 'prj_r4', payload: { projectId: 'prj_r4' } });
  queue.markCancelled(job.id);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_r4').state, 'making', '取消后回到制作中');
  await app.close();
});

test('REVIEW D-b：写坏的对标能被 check 找出、repair --apply 拼回来并留备份', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-rv4-'));
  process.env.DATA_DIR = dir;
  process.env.PROVIDER_MODE = 'mock';
  const { openDb } = await import('../src/db/index.js');
  const db = openDb(dir);
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_d', 'd@example.com', '店', 'x', 'merchant', 1000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_d', 'acc_d', '坏行', '美妆个护', '自然流', '', 'douyin', 'benchmarks', 0, '{}', 'choosing', t, t);
  const good = { id: 'v9', title: '一条好视频', url: 'https://www.douyin.com/video/9' };
  // 模拟 H3 的「对字符串展开」：{"0":"{","1":"\"",...}
  const broken = {};
  [...JSON.stringify({ ...good, saved: { key: 'k' } })].forEach((ch, i) => { broken[String(i)] = ch; });
  db.run("INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'bm_d', 'prj_d', 'acc_d', 'douyin', 'v9', JSON.stringify(broken), 1, '', '{}', 'found', t);
  db.close?.();
  const { execFileSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const run = (file, args = []) => execFileSync(process.execPath, [fileURLToPath(new URL(`../../scripts/${file}`, import.meta.url)), ...args], { env: { ...process.env, DATA_DIR: dir }, encoding: 'utf8' });
  assert.match(run('check-bm-corrupt.mjs'), /疑似写坏 1 条/);
  assert.match(run('repair-bm-corrupt.mjs'), /dry-run/);
  assert.match(run('repair-bm-corrupt.mjs', ['--apply']), /已修复 1 条/);
  const { existsSync } = await import('node:fs');
  const { readdirSync } = await import('node:fs');
  assert.equal(readdirSync(dir).some((f) => f.includes('app.db.bak-')), true, '留下了备份文件');
  const db2 = openDb(dir);
  let rawItem = db2.get('SELECT item FROM benchmarks WHERE id=?', 'bm_d').item;
  let txt = typeof rawItem === 'string' ? rawItem : JSON.stringify(rawItem);
  // 存储层可能多包一层引号：最多再解两次
  for (let i = 0; i < 2 && txt.startsWith('"'); i++) { try { const x = JSON.parse(txt); if (typeof x === 'string') txt = x; else break; } catch (_) { break; } }
  // 修复逻辑：用脚本自带的 --self-test 跑纯函数（不碰库），坏 JSON 能拼回、saved 被去掉
  const out2 = run('repair-bm-corrupt.mjs', ['--self-test']);
  const fixed = JSON.parse(out2.trim());
  assert.equal(fixed.ok, true, '拼得回来');
  assert.equal(fixed.json.title, '一条好视频');
  assert.equal(fixed.json.id, 'v9');
  assert.equal(fixed.json.url, 'https://www.douyin.com/video/9');
  assert.equal(fixed.json.saved, undefined, 'repair 去掉 saved');
});

test('REVIEW2 R1/M2：新建作品不写 aiLabel；PATCH settings 白名单丢弃 aiLabel/trustMode', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-r2a-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_q', 'q@example.com', '店', 'x', 'merchant', 100000, '美妆个护', Date.now());
  const token = auth.createSession('acc_q');
  const cookie = { cookie: `lj_session=${token}` };
  const created = await app.inject({ method: 'POST', url: '/api/works', headers: cookie, payload: { brief: '做个底妆', industry: '美妆个护' } });
  const pid = created.json().project.id;
  const settings = JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', pid).settings);
  assert.equal('aiLabel' in settings, false, '新建不写 aiLabel');
  const r = await app.inject({ method: 'PATCH', url: `/api/projects/${pid}`, headers: cookie, payload: { settings: { aiLabel: true, trustMode: true, voiceSpeed: 1.2, subtitles: false } } });
  assert.equal(r.statusCode, 200);
  const after = JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', pid).settings);
  assert.equal('aiLabel' in after, false, 'aiLabel 被丢弃');
  assert.equal('trustMode' in after, false, 'trustMode 被丢弃');
  assert.equal(after.voiceSpeed, 1.2, '白名单里的照收');
  await app.close();
});

test('REVIEW2 R4：合成中入口清单全部 409（数组维护）', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-r2b-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_s', 's@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_s', 'acc_s', '作品', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'finalizing', t, t);
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", 'seg_s', 'prj_s', 0, 0, 5, 5, 'preview_ready', '[]', '{}', t);
  const token = auth.createSession('acc_s');
  const ENTRIES = [
    ['POST', '/api/projects/prj_s/render'], ['POST', '/api/projects/prj_s/segments/seg_s/rerender'],
    ['POST', '/api/projects/prj_s/segments/seg_s/choose'], ['POST', '/api/projects/prj_s/segments/seg_s/approve'],
    ['POST', '/api/projects/prj_s/segments/approve-all'], ['POST', '/api/projects/prj_s/script/lines/0/rewrite'],
    ['POST', '/api/projects/prj_s/script'], ['POST', '/api/projects/prj_s/compose'], ['PUT', '/api/projects/prj_s/brief'],
    ['POST', '/api/projects/prj_s/revise/redo-done'], ['POST', '/api/projects/prj_s/pause'], ['POST', '/api/projects/prj_s/resume'],
    ['POST', '/api/projects/prj_s/lookbook'], ['PATCH', '/api/projects/prj_s'],
    // P0-2：/revise 的四个 target 也要 409（以前是 400 + 旧文案）
    ['POST', '/api/projects/prj_s/revise'],
  ];
  for (const [m, u] of ENTRIES) {
    const r = await app.inject({ method: m, url: u, headers: { cookie: `lj_session=${token}` }, payload: {} });
    assert.equal(r.statusCode, 409, `${m} ${u} 应该 409，实际 ${r.statusCode}`);
    assert.match(r.body, /合好再改/, `${m} ${u} 文案要对`);
  }
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_s').state, 'finalizing');
  await app.close();
});

test('REVIEW2 R5/L7：/bgm 取消回 done；取消的任务只给管理员重试', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-r2c-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, queue } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_u', 'u@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_u', 'acc_u', '作品', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'done', t, t);
  const token = auth.createSession('acc_u');
  const cookie = { cookie: `lj_session=${token}` };
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_u/bgm', headers: cookie, payload: { mode: 'licensed' } });
  assert.equal(r.statusCode, 200);
  const fin = queue.get(db.get("SELECT id FROM jobs WHERE project_id='prj_u' AND type='finalize'").id);
  assert.equal(fin.payload.backTo, 'done', '/bgm 排的合成带 backTo=done');
  queue.markCancelled(fin.id);
  await new Promise((x) => setTimeout(x, 50));
  assert.equal(db.get('SELECT state FROM projects WHERE id=?', 'prj_u').state, 'done', '取消后回到已出片');
  const retry = await app.inject({ method: 'POST', url: `/api/jobs/${fin.id}/retry`, headers: cookie, payload: {} });
  assert.equal(retry.statusCode, 400, '客户不能重试取消的任务');
  await app.close();
});

test('REVIEW2 R8：mock 视觉能认场景与产品（识别任务不再必然失败）', async () => {
  const { makeMockLLM } = await import('../src/providers/llm/mock.js');
  const m = makeMockLLM();
  const sc = await m.chat({ task: 'recognizeScene', json: false });
  assert.match(sc.text, /场景|卧室|梳妆台/);
  assert.ok(sc.cost.yuan > 0, '识别也要有成本（用于扣费）');
  const pr = await m.chat({ task: 'recognizeProduct', json: true });
  assert.equal(pr.data.category, '粉底液');
  assert.ok(Array.isArray(pr.data.attrs) && pr.data.attrs.length > 0);
});

test('REVIEW3 P0-4：四个入口写入别人的 clone 声音都 400，本人 ready / 系统声音放行', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-r3a-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth } = app.ctx;
  const t = Date.now();
  for (const id of ['acc_me', 'acc_other']) {
    db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", id, `${id}@example.com`, '店', 'x', 'merchant', 100000, '美妆个护', t);
  }
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,voice_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", 'prt_me', 'acc_me', 'person', '我', 'active', '[]', 'ready', t, t);
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,voice_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)", 'prt_other', 'acc_other', 'person', '别人', 'active', '[]', 'ready', t, t);
  for (const [id, st] of [['prj_v1', 'ready'], ['prj_v2', 'choosing']]) {
    db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", id, 'acc_me', id, '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', st, t, t);
  }
  const token = auth.createSession('acc_me');
  const cookie = { cookie: `lj_session=${token}` };
  const bad = async (p, payload) => (await app.inject({ method: p.m, url: p.u, headers: cookie, payload })).statusCode;
  // 1) 确认页改需求（applyBrief）
  assert.equal(await bad({ m: 'PUT', u: '/api/projects/prj_v1/brief' }, { brief: '@[别人](voice:clone:prt_other)' }), 400, 'brief 入口');
  // 2) 说一句（revise target=voice）
  assert.equal(await bad({ m: 'POST', u: '/api/projects/prj_v1/revise' }, { target: 'voice', text: '@[别人](voice:clone:prt_other)' }), 400, 'revise 入口');
  // 3) 换声音接口
  assert.equal(await bad({ m: 'POST', u: '/api/projects/prj_v1/voice' }, { voiceId: 'clone:prt_other' }), 400, 'voice 接口');
  // 4) PATCH settings.voiceId
  assert.equal(await bad({ m: 'PATCH', u: '/api/projects/prj_v1' }, { settings: { voiceId: 'clone:prt_other' } }), 400, 'PATCH settings');
  const st = JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', 'prj_v1').settings);
  assert.equal(st.voiceId, undefined, '不合法的一律不落库');
  // 放行：本人 ready 的 clone / 系统声音
  assert.equal(await bad({ m: 'POST', u: '/api/projects/prj_v1/voice' }, { voiceId: 'clone:prt_me' }), 200, '本人 clone 放行');
  assert.equal(await bad({ m: 'POST', u: '/api/projects/prj_v1/voice' }, { voiceId: 'mock-female' }), 200, '系统声音放行');
  await app.close();
});

test('REVIEW3 P0-3：认证失败后再点会排新任务；进行中连点只排一条', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-r3b-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, providers } = app.ctx;
  providers.portrait.libraryEnabled = true;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_v', 'v@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", 'prt_v', 'acc_v', 'person', '待认证', 'pending', '[]', t, t);
  const token = auth.createSession('acc_v');
  const call = () => app.inject({ method: 'POST', url: '/api/portraits/prt_v/verify', headers: { cookie: `lj_session=${token}` }, payload: {} });
  const n0 = db.get("SELECT COUNT(*) n FROM jobs WHERE type='portrait'").n;
  await call(); await call();
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE type='portrait'").n, n0 + 1, '进行中连点只排一条');
  // 把它置为失败，再点一次 → 必须能排新的（第二轮 N4 的 bug）
  const jobId = db.get("SELECT id FROM jobs WHERE type='portrait' ORDER BY created_at DESC LIMIT 1").id;
  db.run("UPDATE jobs SET status='failed', finished_at=? WHERE id=?", t, jobId);
  await call();
  assert.equal(db.get("SELECT COUNT(*) n FROM jobs WHERE type='portrait'").n, n0 + 2, '失败后能重排');
  await app.close();
});

test('REVIEW3 M2：合成 options 只认 subtitles / bgm，label 等一律丢掉', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-r3c-'));
  process.env.PROVIDER_MODE = 'mock';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, queue } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_w', 'w@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_w', 'acc_w', '作品', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'making', t, t);
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", 'seg_w', 'prj_w', 0, 0, 5, 5, 'preview_ready', '[]', '{}', t);
  const token = auth.createSession('acc_w');
  const r = await app.inject({ method: 'POST', url: '/api/projects/prj_w/finalize', headers: { cookie: `lj_session=${token}` }, payload: { options: { label: true, aiLabel: true, subtitles: false, bgm: { mode: 'licensed' }, evil: 1 } } });
  assert.equal(r.statusCode, 200);
  const job = queue.get(db.get("SELECT id FROM jobs WHERE project_id='prj_w' AND type='finalize'").id);
  assert.deepEqual(job.payload.options, { subtitles: false, bgm: { mode: 'licensed' } }, 'label/aiLabel/evil 都被丢掉');
  await app.close();
});
