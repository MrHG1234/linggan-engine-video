// D98：导出剪映工程（要装了 pyJianYingDraft 的 Python：JIANYING_PYTHON 指过去；没装就跳过）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { synthVideo } from '@lj/media';

const PY = process.env.JIANYING_PYTHON;
test('D98-8 导出剪映工程：zip 里是一个草稿文件夹；素材路径写成客户电脑上草稿位置下面的路径；没有无字版的成片导不了', { skip: !PY && '没配 JIANYING_PYTHON（装了 pyJianYingDraft 的 Python）' }, async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-jy-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, auth, providers } = app.ctx;
  const t = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,created_at) VALUES(?,?,?,?,?,?,?)", 'acc_jy', 'jy@example.com', '店', 'x', 'merchant', 100000, t);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'prj_jy', 'acc_jy', '珠宝口播', '美妆个护', '自然流', '', 'douyin', 'done', 0, '{}', 'done', t, t);
  const dir = mkdtempSync(join(tmpdir(), 'lj-jyv-'));
  const v = await synthVideo(join(dir, 'clean.mp4'), { scenes: [{ dur: 3, color: 'gray', face: true }], width: 360, height: 640, fps: 24 });
  const plan = { width: 360, height: 640, duration: 3, items: [
    { type: 'subtitle', text: '我们这套满钻复古手镯', hl: '满钻', hlColor: '#FFDC00', hlScale: 1.2, start: 0.2, end: 2.5, cx: 0.5, cy: 0.8, size: 0.035, color: '#FFFFFF', stroke: '#000000', strokeW: 0.12, font: '思源黑体 Bold' },
    { type: 'huazi', text: '升级！', start: 1, end: 2, cx: 0.3, cy: 0.45, size: 0.06, color: '#FFFFFF', stroke: '#000000', anim: 'pop', font: '思源黑体 Bold' },
    { type: 'arrow', start: 0.5, end: 2, cx: 0.7, cy: 0.3, w: 0.16 }, { type: 'effect', name: '彩带', start: 1, end: 2.5 },
  ] };
  const pf = join(dir, 'plan.json'); writeFileSync(pf, JSON.stringify(plan));
  await providers.storage.put('acc/acc_jy/proj/prj_jy/exports/v1/无字版.mp4', v);
  await providers.storage.put('acc/acc_jy/proj/prj_jy/exports/v1/字幕花字计划.json', pf);
  await providers.storage.put('acc/acc_jy/proj/prj_jy/exports/v1/成片.mp4', v);
  db.run("INSERT INTO renders(id,project_id,version,status,video_key,options,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)", 'rnd_jy', 'prj_jy', 1, 'succeeded', 'acc/acc_jy/proj/prj_jy/exports/v1/成片.mp4', JSON.stringify({ cleanKey: 'acc/acc_jy/proj/prj_jy/exports/v1/无字版.mp4', planKey: 'acc/acc_jy/proj/prj_jy/exports/v1/字幕花字计划.json' }), t, t);
  const token = auth.createSession('acc_jy');
  const root = 'C:/Users/某某/AppData/Local/JianyingPro/User Data/Projects/com.lveditor.draft';
  const noRoot = await app.inject({ method: 'GET', url: '/api/projects/prj_jy/jianying.zip', headers: { cookie: `lj_session=${token}` } });
  assert.equal(noRoot.statusCode, 400, '没填草稿位置');
  const res = await app.inject({ method: 'GET', url: `/api/projects/prj_jy/jianying.zip?root=${encodeURIComponent(root)}`, headers: { cookie: `lj_session=${token}` } });
  assert.equal(res.statusCode, 200, res.body.slice(0, 300));
  const zipFile = join(dir, 'out.zip'); writeFileSync(zipFile, res.rawPayload);
  const { execFileSync } = await import('node:child_process');
  const listing = execFileSync(PY, ['-c', `import zipfile,json,sys;sys.stdout.reconfigure(encoding='utf-8');z=zipfile.ZipFile(sys.argv[1]);n=[x for x in z.namelist() if x.endswith('draft_content.json')][0];d=json.loads(z.read(n));print(json.dumps({'files':z.namelist(),'video':d['materials']['videos'][0]['path'],'texts':len(d['materials']['texts']),'effects':len(d['materials'].get('video_effects',[]))},ensure_ascii=False))`, zipFile], { encoding: 'utf8' });
  const info = JSON.parse(listing.trim().split('\n').pop());
  assert.ok(info.files.some((f) => /（灵感引擎 v1）\/materials\/video\.mp4$/.test(f)), '草稿文件夹里带着素材');
  assert.ok(info.video.startsWith(root.replace(/\/$/, '')), `素材路径在客户的草稿位置下：${info.video}`);
  assert.equal(info.texts, 2, '字幕 + 花字两层字');
  assert.ok(info.effects >= 1, '彩带特效');
  // 老成片（没有无字版）导不了
  db.run("UPDATE renders SET options='{}' WHERE id='rnd_jy'");
  const old = await app.inject({ method: 'GET', url: `/api/projects/prj_jy/jianying.zip?root=${encodeURIComponent(root)}`, headers: { cookie: `lj_session=${token}` } });
  assert.equal(old.statusCode, 404);
  await app.close();
});
