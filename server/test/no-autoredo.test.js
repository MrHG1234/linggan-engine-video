// 12-14 老板拍板：默认不自动重做（每段只生成 1 版直接给客户预览，要不要再抽一次由客户决定）；分段在应用内直接播放、不触发下载。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

test('NOREDO-1：默认配置下检查不达标也只生成 1 版、扣 1 笔、直接 preview_ready 交给客户', async () => {
  delete process.env.QC_MAX_RERENDER;
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-nr-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  assert.equal(S.cfg.qc.maxRerender, 0, '默认自动重做轮次是 0');
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const { projectView } = await import('../src/routes/index.js');
  const { synthVideo } = await import('@lj/media');
  const T = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_nr', 'nr@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['美妆个护']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_nr', 'acc_nr', 'nr', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'making', T, T);
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 2 }, shots: [], texts: [] }), 'prj_nr');
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", 'seg_nr', 'prj_nr', 0, 0, 2, 2, 'pending', '[]', '{}', 'acc/acc_nr/proj/prj_nr/seg0.mp4', 0, T);
  const vid = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-nrv-')), 'g.mp4'), { scenes: [{ dur: 2, color: 'gray' }], width: 180, height: 320, audio: 'none' });
  S.modelUrl = async (k) => 'mock://' + k;
  const engine = S.providers.video.primary;
  let submits = 0;
  engine.submit = async () => ({ taskId: 't' + (++submits) });
  engine.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(vid).href });
  const llm0 = S.llm;
  S.llm = async (ctx, task, ...rest) => {
    if (task !== 'qc') return llm0(ctx, task, ...rest);
    return { productScore: 0.4, faceScore: 0.4, defectScore: 0.4, hardFail: false, issues: [{ frame: 2, type: 'product', severity: 'medium', issue: '手串珠子颜色比参考图偏浅' }], summary: '产品颜色偏差（产品 40 分）' };
  };
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_nr', projectId: 'prj_nr', payload: { projectId: 'prj_nr', segmentId: 'seg_nr', candidates: 1 } });
  const r = await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id)));
  const cands = db.all("SELECT id, round FROM candidates WHERE segment_id='seg_nr'");
  assert.equal(cands.length, 1, '只生成 1 版');
  assert.equal(submits, 1, '只提交 1 次视频生成');
  assert.equal(r.chosen, cands[0].id);
  const seg = db.get("SELECT status, chosen_candidate_id c FROM segments WHERE id='seg_nr'");
  assert.equal(seg.status, 'preview_ready');
  assert.equal(seg.c, cands[0].id);
  assert.equal(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_nr' AND kind='video'").n, 1, '只扣 1 笔视频生成');
  // 检查意见作为温和提示给到前端：不出分数、不出厂商名
  const v = await projectView(S, 'prj_nr');
  const pv = v.segments[0].previews[0];
  assert.ok(pv.tip && pv.tip.includes('手串珠子颜色比参考图偏浅'), String(pv.tip));
  assert.ok(!/\d+\s*分(?!钟)|千问|Qwen|Seedance|质检/.test(pv.tip), pv.tip);
  assert.equal(pv.qc, undefined, '原始检查结果不给前端');
  assert.equal(pv.score, undefined);
  await app.close();
});

test('NOREDO-2：candTip 达标不提示、不达标给一句温和中文', async () => {
  const { candTip } = await import('../src/routes/index.js');
  assert.equal(candTip({ issues: [] }, 0.9, 0.75), null);
  assert.equal(candTip(null, 0.1, 0.75), null);
  const t = candTip({ hardFail: true, issues: ['Seedance 画面里多出一只手'] }, 0.9, 0.75);
  assert.ok(t.startsWith('这版可能有点小瑕疵') && !/Seedance/.test(t), t);
  assert.ok(candTip({ issues: [], summary: '' }, 0.3, 0.75).includes('重做这段'));
});

test('PREVIEW-1：分段卡片在应用内弹窗播放，不再新窗口打开视频直链', () => {
  const walk = (d) => readdirSync(d).flatMap((x) => { const p = join(d, x); return statSync(p).isDirectory() ? walk(p) : /\.jsx?$/.test(x) ? [p] : []; });
  const bad = [];
  for (const f of walk(fileURLToPath(new URL('../../web/src', import.meta.url)))) {
    const s = readFileSync(f, 'utf8');
    for (const m of s.matchAll(/window\.open\([^)]*(videoUrl|clipUrl|rawUrl)[^)]*\)/g)) bad.push(f + '：' + m[0]);
  }
  assert.deepEqual(bad, []);
  const m = readFileSync(new URL('../../web/src/pages/work/Making.jsx', import.meta.url), 'utf8');
  assert.ok(/function SegPreview/.test(m), '有应用内预览弹窗');
  assert.ok(/<video[^>]*controls[^>]*autoPlay[^>]*playsInline/.test(m), '弹窗里用 video 直接播放');
  assert.ok(m.includes('clipUrl') && m.includes('对照'), '可以对照原片这一段');
});

// 2026-12-15 实测卡死：Seedance 400（参考视频 60.002 fps 超上限）一路冒到队列层变成任务失败，
// 但段状态没人回写，一直停在 rendering → 界面永远显示「正在做第 1 段」转圈，客户以为死机。
test('REJECT-1：上游 400 拒收 → 段标成 failed（不再卡在 rendering），且候选不再无限排队', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-rj-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const { AppError } = await import('@lj/shared');
  const { synthVideo } = await import('@lj/media');
  const T = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_rj', 'rj@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['美妆个护']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_rj', 'acc_rj', 'rj', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'making', T, T);
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 2 }, shots: [], texts: [] }), 'prj_rj');
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", 'seg_rj', 'prj_rj', 0, 0, 2, 2, 'pending', '[]', '{}', 'acc/acc_rj/proj/prj_rj/seg0.mp4', 0, T);
  // 参考片段故意不存在：帧率兜底读不到文件时必须放行，不能自己把整段挡死
  const vid = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-rjv-')), 'g.mp4'), { scenes: [{ dur: 2, color: 'gray' }], width: 180, height: 320, audio: 'none' });
  S.modelUrl = async (k) => 'mock://' + k;
  const engine = S.providers.video.primary;
  engine.submit = async () => { throw new AppError('PROVIDER_REJECT', 'Seedance返回错误（400 InvalidParameter）：video frame rate must be less than or equal to 60'); };
  engine.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(vid).href });
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_rj', projectId: 'prj_rj', payload: { projectId: 'prj_rj', segmentId: 'seg_rj', candidates: 1 } });
  const err = await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id))).then(() => null, (e) => e);
  assert.ok(err, '上游拒收要让任务失败');
  // 注意：这里断言的是「这一版以失败收场」这个结果，而不是 err.code。
  // renderSegmentHandler 在所有候选都失败时统一抛 PROVIDER_ERROR（"所有候选都生成失败"），
  // 上游 400 的原始 code 落在候选行的 error 上；PROVIDER_REJECT 本身的映射与不可重试性见 live-api.test.js。
  const seg = db.get("SELECT status, error FROM segments WHERE id='seg_rj'");
  assert.equal(seg.status, 'failed', '段不能停在 rendering');
  assert.ok(!/InvalidParameter|content\[|seedance/i.test(seg.error || ''), `客户看到的话不能带上游报文：${seg.error}`);
  const c = db.get("SELECT status, error FROM candidates WHERE segment_id='seg_rj'");
  assert.equal(c.status, 'failed', '候选要落成 failed，不能一直 queued 反复提交');
  assert.ok(!/InvalidParameter|seedance/i.test(c.error || ''), c.error);
  await app.close();
});
