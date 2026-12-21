// 2026-12-15 拍板：Seedance 2.5 的 edit 对含真人的参考视频固定返回
// InputVideoSensitiveContentDetected.PrivacyInformation，打码三级（none/eyes/upper）也救不回来。
// 这时这一版改投阿里百炼 HappyWan（全能参考），默认 720P 继续做，而不是让整段失败。
//
// 这里测的是 render.js 里的实际切换行为，不是 provider 本身（provider 的报文格式见 live-api.test.js）：
//   1) 打码三级用尽后才切，不是一上来就切
//   2) 切换后候选记的 provider 是 happywan（轮询才知道该问谁）
//   3) 真正发出去的请求体里 resolution 是 720P（HappyWan 只认 480P/720P/1080P）
//   4) 切换成功就走完，段落到 preview_ready，不因为被拒过就整段失败
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const jsonRes = (obj, status = 200) => ({ ok: status < 400, status, headers: new Map([['content-type', 'application/json']]), async text() { return JSON.stringify(obj); }, async arrayBuffer() { const b = Buffer.from(JSON.stringify(obj)); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } });

async function setup(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-hwfb${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const { makeHappyWan } = await import('../src/providers/video/happywan.js');
  const { AppError } = await import('@lj/shared');
  const { synthVideo } = await import('@lj/media');
  const T = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_fb', 'fb@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['美妆个护']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_fb', 'acc_fb', 'fb', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'making', T, T);
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 5 }, shots: [], texts: [] }), 'prj_fb'); // Seedance 视频编辑要求参考 4~30 秒，段要 ≥4 秒才会先走 Seedance
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", 'seg_fb', 'prj_fb', 0, 0, 5, 5, 'pending', '[]', '{}', 'acc/acc_fb/proj/prj_fb/seg0.mp4', 1, T);
  // 参考片段要真实存在：打码两级要在这条片段上真跑 ffmpeg，否则测不到「三级用尽」这条路径
  const src = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-fbv-')), 'ref.mp4'), { scenes: [{ dur: 2, color: 'gray' }], width: 180, height: 320, audio: 'none' });
  const { readFileSync } = await import('node:fs');
  await S.storage.put('acc/acc_fb/proj/prj_fb/seg0.mp4', readFileSync(src));
  const out = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-fbo-')), 'out.mp4'), { scenes: [{ dur: 2, color: 'silver' }], width: 180, height: 320, audio: 'none' });
  // HappyWan 的 buildBody 要求参考视频是公网 URL（真实环境走 TOS），所以这里给假 https 地址
  S.modelUrl = async (k) => 'https://v.test/' + String(k).split('/').pop();
  // 主引擎：每一次提交都被当真人性内容拒收（模拟 Seedance 2.5 的固定行为）
  const primary = S.providers.video.primary;
  let primarySubmits = 0;
  primary.submit = async () => { primarySubmits++; throw new AppError('PRIVACY_VIDEO', "Seedance返回错误（400）：InputVideoSensitiveContentDetected.PrivacyInformation"); };
  primary.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(out).href });
  // 真 HappyWan 适配器 + 假 fetch：验证它最终发出去的报文
  const hwCfg = {
    video: {
      segmentResolution: '720p',
      happywan: { apiKey: 'ds-key', baseUrl: 'https://ws-fb.cn-beijing.maas.aliyuncs.com', model: 'happywan', resolution: '720p', pricePerSec: 0.6 },
    },
  };
  const calls = [];
  const fakeFetch = async (url, init = {}) => {
    calls.push({ method: init.method || 'POST', url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    if ((init.method || 'POST') === 'GET') return jsonRes({ output: { task_status: 'SUCCEEDED', video_url: pathToFileURL(out).href } });
    return jsonRes({ output: { task_id: 'hw-task-1', task_status: 'PENDING' } });
  };
  const hw = makeHappyWan(hwCfg, { fetchImpl: fakeFetch });
  const get0 = S.providers.video.get;
  S.providers.video.get = (n) => (n === 'happywan' ? hw : get0?.call(S.providers.video, n));
  S.cfg.video.happywan = { baseUrl: 'https://ws-fb.cn-beijing.maas.aliyuncs.com', apiKey: 'ds-key', model: 'happywan', resolution: '720p', pricePerSec: 0.6, fallbackOnPrivacy: true };
  const llm0 = S.llm;
  S.llm = async (ctx, task, ...rest) => {
    if (task !== 'qc') return llm0(ctx, task, ...rest);
    return { productScore: 0.9, faceScore: 0.9, defectScore: 0.9, hardFail: false, issues: [], summary: '看着没问题' };
  };
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_fb', projectId: 'prj_fb', payload: { projectId: 'prj_fb', segmentId: 'seg_fb', candidates: 1 } });
  const run = () => renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id)));
  return { app, db, S, queue, run, calls, hw, primary, get primarySubmits() { return primarySubmits; }, out };
}

test('PRIVACY 兜底-1：打码三级用尽后切 HappyWan，请求体是 720P，段做完不失败', async () => {
  const t = await setup('a');
  const r = await t.run();
  assert.ok(r?.chosen, '最终有一段可用的成片');
  // 三次打码各提交一次，都拒；第四次改投 HappyWan —— 说明是「打码用尽」才切，不是一被拒就切
  // 2026-12-17：没选人物 = 保留原视频里的人，打码会挡住要保留的脸 → 有兜底引擎时被拒一次就直接换 HappyWan
  assert.equal(t.primarySubmits, 1, '保留原人物：不打码，主引擎被拒 1 次就换兜底');
  const posts = t.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1, 'HappyWan 只提交一次');
  assert.equal(posts[0].body.parameters.resolution, '720P', 'HappyWan 只认 480P/720P/1080P，默认 720P');
  assert.equal(posts[0].body.parameters.watermark, false);
  assert.ok(!('seed' in posts[0].body.parameters), 'HappyWan 不传 seed');
  // 参考视频进 media[0]；type 必须是 reference_video：写 'video' 会被上游判 InvalidParameter「Unsupported media type」
  assert.equal(posts[0].body.input.media[0].type, 'reference_video');
  // D83：HappyWan 按万相3.0 口径用「参考@视频1」开头的画布式写法，并且提交前按 wan3 skill 优化过
  assert.ok(posts[0].body.input.prompt.startsWith('参考@视频1，'), posts[0].body.input.prompt.slice(0, 80));
  const req = JSON.parse(t.db.get("SELECT request FROM candidates WHERE segment_id='seg_fb'").request);
  assert.equal(req.promptOpt?.skill, 'wan3-prompt-optimizer', '换到 HappyWan 后用 wan3 skill 优化');
  assert.ok(req.draftPrompt.startsWith('参考@视频1，'), '草稿也按 HappyWan 的写法重拼');
  assert.equal(req.prompt, posts[0].body.input.prompt, '发出去的就是优化后的提示词');
  // 候选记的 provider 必须是 happywan，否则轮询会去问错引擎
  const c = t.db.get("SELECT provider, status FROM candidates WHERE segment_id='seg_fb'");
  assert.equal(c.provider, 'happywan', '候选改记到 happywan 名下');
  assert.equal(c.status, 'succeeded');
  const seg = t.db.get("SELECT status, chosen_candidate_id FROM segments WHERE id='seg_fb'");
  assert.equal(seg.status, 'preview_ready', '被拒过也要把这段做完');
  assert.ok(seg.chosen_candidate_id);
  // 只有成功那一次扣费（提交被拒的没有扣）
  const charges = t.db.all("SELECT provider FROM cost_ledger WHERE project_id='prj_fb' AND kind='video'");
  assert.equal(charges.length, 1, `只扣一笔视频费用：${JSON.stringify(charges)}`);
  assert.equal(charges[0].provider, 'happywan', '扣在兜底引擎上');
  await t.app.close();
});

test('PRIVACY 兜底-3：参考图被判含真人（InputImageSensitiveContentDetected）也切 HappyWan，图片换公网地址', async () => {
  const t = await setup('c');
  const { AppError } = await import('@lj/shared');
  const T = Date.now();
  t.db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,created_at) VALUES(?,?,?,?,?,?,?)', 'ast_c1', 'acc_fb', 'product', '裙子', 'acc/acc_fb/assets/product/c1.jpg', 'image/jpeg', T);
  t.db.run('UPDATE projects SET product=? WHERE id=?', JSON.stringify({ name: '裙子', immutable: {}, assetIds: ['ast_c1'] }), 'prj_fb');
  // 主引擎平时拿的是 dataURL（base64），HappyWan 的 input.media[].url 只要公网地址
  t.S.dataUrlOfKey = async () => 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';
  let primarySubmits = 0;
  t.primary.submit = async () => { primarySubmits++; throw new AppError('PRIVACY_IMAGE', 'Seedance返回错误（400）：InputImageSensitiveContentDetected.PrivacyInformation'); };
  const r = await t.run();
  assert.ok(r?.chosen, '最终有一段可用的成片');
  assert.equal(primarySubmits, 1, '图片拒收不打码重试，直接切兜底引擎');
  const posts = t.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 1, 'HappyWan 只提交一次');
  const media = posts[0].body.input.media;
  assert.equal(media[0].type, 'reference_video');
  const img = media.find((m) => m.type === 'reference_image');
  assert.ok(img, '参考图要带给 HappyWan');
  assert.ok(/^https:\/\//.test(img.url || ''), `HappyWan 参考图必须是公网 URL：${img.url}`);
  const c = t.db.get("SELECT provider, status FROM candidates WHERE segment_id='seg_fb'");
  assert.equal(c.provider, 'happywan', '候选改记到 happywan 名下');
  assert.equal(c.status, 'succeeded');
  const seg = t.db.get("SELECT status FROM segments WHERE id='seg_fb'");
  assert.equal(seg.status, 'preview_ready', '被拒过也要把这段做完');
  await t.app.close();
});

test('PRIVACY 兜底-2：关掉开关 / 当前就是 HappyWan 时不再切换，按原样失败', async () => {
  const t = await setup('b');
  t.S.cfg.video.happywan = { ...t.S.cfg.video.happywan, fallbackOnPrivacy: false };
  const err = await t.run().then(() => null, (e) => e);
  assert.ok(err, '没有兜底时要如实失败，不能假装成功');
  assert.equal(t.primarySubmits, 3, '仍然先试完三级打码');
  assert.equal(t.calls.length, 0, '不会偷偷投 HappyWan');
  const seg = t.db.get("SELECT status, error FROM segments WHERE id='seg_fb'");
  assert.equal(seg.status, 'failed', '段落到 failed，界面才不会一直转圈');
  assert.ok(!/PrivacyInformation|Seedance/i.test(seg.error || ''), `客户看到的话不能带上游报文：${seg.error}`);
  await t.app.close();
});
