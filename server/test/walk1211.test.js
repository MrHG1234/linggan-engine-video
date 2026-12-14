// 12-11 客户走查修正：scrub 不吃「分钟」、402 提示不估积分、合成中提示统一、自动重做每段最多一次。
// （本人认证扫码弹窗、09b 存失败原因是界面行为，断言在 scripts/e2e-mock.mjs 的浏览器步骤里）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { scrub } from '../src/customer-text.js';

const rd = (f) => readFileSync(new URL(`../../web/src/${f}`, import.meta.url), 'utf8');

test('WALK-2：scrub 只删分数，不把「分钟」吃掉', () => {
  assert.equal(scrub('请完成人像认证（约 1 分钟）'), '请完成人像认证（约 1 分钟）');
  assert.equal(scrub('第 2 段生成中，约 4~6 分钟'), '第 2 段生成中，约 4~6 分钟');
  assert.equal(scrub('大约 25 分钟后自动继续'), '大约 25 分钟后自动继续');
  assert.ok(!/82|分/.test(scrub('产品 82 分')), `产品分数要删：${scrub('产品 82 分')}`);
  assert.ok(!/75|分/.test(scrub('不够满意（≥75 分），再做一版')), `阈值要删：${scrub('不够满意（≥75 分），再做一版')}`);
  assert.ok(!/\d/.test(scrub('（≥75 分）')));
});

test('WALK-4：合成中点「重做这段」与别处同一句', () => {
  const m = rd('pages/work/Making.jsx');
  assert.ok(!m.includes('合成中，合好再改'), '不再有「合成中，合好再改」');
  const redo = m.match(/const redoSeg = [^\n]*/)?.[0] || '';
  assert.ok(redo.includes('正在合成，合好再改'), redo);
});

test('WALK-5：积分不够的提示不估积分数字', () => {
  for (const f of ['pages/work/Find.jsx', 'pages/Work.jsx']) {
    const src = rd(f);
    const tips = [...src.matchAll(/'(积分不够[^']*)'/g)].map((x) => x[1]);
    assert.ok(tips.length, `${f} 有 402 提示`);
    for (const t of tips) {
      assert.equal(t, '积分不够，充值后再开始', `${f}：${t}`);
      assert.ok(!/\d/.test(t));
    }
  }
  // 全前端：不出现「约 / 大约 N 积分」这类估算
  const walk = (d) => readdirSync(d).flatMap((x) => { const p = join(d, x); return statSync(p).isDirectory() ? walk(p) : /\.jsx?$/.test(x) ? [p] : []; });
  const bad = [];
  for (const f of walk(fileURLToPath(new URL('../../web/src', import.meta.url)))) {
    if (/Admin\.jsx$/.test(f)) continue;
    const s = readFileSync(f, 'utf8');
    for (const m of s.matchAll(/(大?约|每条|左右)[^'"`\n]{0,8}\d+\s*积分|\d+\s*积分\s*左右/g)) bad.push(`${f}：${m[0]}`);
  }
  assert.deepEqual(bad, []);
});

test('WALK-6：显式开启自动重做（QC_MAX_RERENDER=1）时，检查一直不达标一段最多 2 版，用分数高的一版，扣 2 笔', async () => {
  process.env.QC_MAX_RERENDER = '1';
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'lj-w6-'));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const { synthVideo } = await import('@lj/media');
  const T = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_w6', 'w6@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['美妆个护']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_w6', 'acc_w6', 'w6', '美妆个护', '自然流', '', 'douyin', 'make', 0, '{}', 'making', T, T);
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 2 }, shots: [], texts: [] }), 'prj_w6');
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", 'seg_w6', 'prj_w6', 0, 0, 2, 2, 'pending', '[]', '{}', 'acc/acc_w6/proj/prj_w6/seg0.mp4', 0, T);
  const vid = await synthVideo(join(mkdtempSync(join(tmpdir(), 'lj-w6v-')), 'g.mp4'), { scenes: [{ dur: 2, color: 'gray' }], width: 180, height: 320, audio: 'none' });
  S.modelUrl = async (k) => `mock://${k}`;
  const engine = S.providers.video.primary;
  let submits = 0;
  engine.submit = async () => ({ taskId: `t${++submits}` });
  engine.poll = async () => ({ status: 'succeeded', videoUrl: pathToFileURL(vid).href });
  const scores = [0.5, 0.3, 0.2, 0.1];
  let qcCalls = 0;
  const llm0 = S.llm;
  S.llm = async (ctx, task, ...rest) => {
    if (task !== 'qc') return llm0(ctx, task, ...rest);
    const s = scores[qcCalls++];
    return { productScore: s, faceScore: s, defectScore: s, hardFail: false, issues: [], summary: '' };
  };
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_w6', projectId: 'prj_w6', payload: { projectId: 'prj_w6', segmentId: 'seg_w6', candidates: 1 } });
  const r = await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id)));
  const cands = db.all("SELECT id, round, score FROM candidates WHERE segment_id='seg_w6' ORDER BY round");
  assert.equal(cands.length, 2, `最多 2 版，实际 ${cands.length}`);
  assert.equal(submits, 2);
  assert.equal(r.chosen, cands[0].id, '用分数最高的一版（首版）');
  assert.equal(db.get("SELECT chosen_candidate_id c FROM segments WHERE id='seg_w6'").c, cands[0].id);
  assert.equal(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_w6' AND kind='video'").n, 2, '扣费 2 笔');
  await app.close();
  delete process.env.QC_MAX_RERENDER;
});
