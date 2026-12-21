// 2026-12-17 口播长度适配（整条时间线）：
//   1) @文案 的稿子原样念：只拆句、只查违禁词，不让 AI 重写
//   2) 配音一律原速：说不完往后顺延，不压缩；多出来的建片尾续拍段（每截 ≤5 秒，最多 60 秒）
//   3) 客户稿子短：成片截在配音结束 + 1 秒
//   4) 片尾续拍段：从上一段尾帧首帧续拍，单独扣费，做完照常对口型 / 检查
//   5) 用客户稿子的作品：字幕和花字交给视频模型画，样式照原片
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const T = Date.now();
async function boot(tag, { scriptText = null, D = 12, sentences } = {}) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-nl${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S } = app.ctx;
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_nl', 'nl@example.com', '店', 'x', 'merchant', 1e7, JSON.stringify(['服饰鞋包']), T);
  let brief = '';
  if (scriptText) {
    db.run('INSERT INTO script_lib(id,account_id,name,text,created_at) VALUES(?,?,?,?,?)', 'sl_1', 'acc_nl', '我的稿子', scriptText, T);
    brief = '用这个 @[我的稿子](script:sl_1)';
  }
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_nl', 'acc_nl', 'nl', '服饰鞋包', '自然流', brief, 'douyin', 'make', 0, '{}', 'making', T, T);
  S.applyBrief('prj_nl', brief);
  const sents = sentences || [{ start: 0.5, end: 2.5, text: '原片第一句话' }, { start: 3, end: 6, text: '原片第二句话说得长一点' }, { start: 7, end: 10, text: '原片第三句' }];
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: D, width: 720, height: 1280 }, transcript: { sentences: sents }, narration: { present: true }, shots: [], texts: [], analysis: {} }), 'prj_nl');
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'seg_0', 'prj_nl', 0, 0, D, D, 'pending', '[]', 'acc/acc_nl/seg0.mp4', 1, T);
  return app;
}
const scriptOf = (db) => { const r = db.get('SELECT * FROM scripts WHERE project_id=? ORDER BY version DESC LIMIT 1', 'prj_nl'); return { ...r, lines: JSON.parse(r.lines), voice: JSON.parse(r.voice || 'null'), checks: JSON.parse(r.checks || '{}') }; };

test('NL-1：@文案 的稿子原样念——只拆句、不调 AI 改写，只查违禁词', async () => {
  const text = '姐妹们这条裙子真的太显瘦了！腰这里是收的，上身特别好看。喜欢的赶紧点下面小黄车。';
  const app = await boot('1', { scriptText: text });
  const { db, services: S, queue } = app.ctx;
  const { analysisTimeline } = await import('../src/pipeline/timeline.js');
  const tl = analysisTimeline(S, S.project('prj_nl'), { total: 12, sentences: S.project('prj_nl').storyboard.transcript.sentences, shots: [] });
  db.run("UPDATE projects SET storyboard=json_set(storyboard,'$.timeline',json(?)) WHERE id=?", JSON.stringify(tl), 'prj_nl');
  let llmScript = 0;
  const llm0 = S.llm; S.llm = async (c, task, ...r) => { if (task === 'script') llmScript++; return llm0(c, task, ...r); };
  const { makeContext } = await import('../src/queue/index.js');
  const { scriptHandler } = await import('../src/pipeline/script.js');
  const job = queue.enqueue({ type: 'write_script', accountId: 'acc_nl', projectId: 'prj_nl', payload: { projectId: 'prj_nl' } });
  const r = await scriptHandler(S).run(makeContext(queue, queue.get(job.id)));
  assert.equal(r.custom, true);
  assert.equal(llmScript, 0, '客户自己的稿子不让 AI 改写');
  const sc = scriptOf(db);
  assert.deepEqual(sc.lines.map((l) => l.text), ['姐妹们这条裙子真的太显瘦了！', '腰这里是收的，上身特别好看。', '喜欢的赶紧点下面小黄车。']);
  assert.ok(sc.lines.every((l) => l.custom));
  assert.equal(sc.lines.map((l) => l.text).join(''), text, '一字不改');
  // 违禁词照查
  const { checkScript } = await import('../src/pipeline/script.js');
  const bad = await checkScript([{ text: '全网最低价，绝对第一' }], [], S.providers.moderation, { customOnly: true });
  assert.ok(bad.some((x) => x.kind === 'taboo'));
  await app.close();
});

test('NL-2：配音一律原速——AI 改写的长句不压缩，后面的句子往后顺延，超出原片的建片尾续拍段', async () => {
  const app = await boot('2', { D: 9 });
  const { db, services: S, queue } = app.ctx;
  // 第 1 句很长（原句只有 2 秒的位置）
  const lines = [
    { index: 0, start: 0.5, end: 2.5, original: '原片第一句话', text: '这一句客户改得特别长特别长特别长说也说不完' },
    { index: 1, start: 3, end: 6, original: '原片第二句', text: '第二句正常' },
    { index: 2, start: 7, end: 9, original: '原片第三句', text: '第三句也正常说完' },
  ];
  db.run('INSERT INTO scripts(id,project_id,version,lines,title,hashtags,created_at) VALUES(?,?,?,?,?,?,?)', 'scr_2', 'prj_nl', 1, JSON.stringify(lines), '', '[]', T);
  const { makeContext } = await import('../src/queue/index.js');
  const { voiceHandler } = await import('../src/pipeline/compose.js');
  const job = queue.enqueue({ type: 'voice', accountId: 'acc_nl', projectId: 'prj_nl', payload: { projectId: 'prj_nl', quiet: true } });
  await voiceHandler(S).run(makeContext(queue, queue.get(job.id)));
  const sc = scriptOf(db);
  const v0 = sc.voice.lines.find((x) => x.index === 0);
  // mock 配音 4.5 字/秒：21 字 ≈ 4.7 秒，比原句位置（2 秒）长，但不压缩
  assert.ok(v0.duration > 4, `第 1 句保持原速 ${v0.duration}s`);
  const l1 = sc.lines[1];
  assert.ok(l1.start >= 0.5 + v0.duration + 0.2, `第 2 句顺延到第 1 句说完之后：${l1.start}`);
  assert.equal(sc.lines[0].origStart, 0.5, '记下原句开口时间（以后重排不累积）');
  const tl = S.project('prj_nl').storyboard.timeline.final;
  assert.ok(tl.tailSec > 0, '说到原片 9 秒之后了：要续拍');
  assert.ok(Math.abs(tl.outLen - (9 + tl.tailSec)) < 0.01);
  const tails = db.all("SELECT * FROM segments WHERE project_id='prj_nl' AND kind='tail' ORDER BY idx");
  assert.ok(tails.length >= 1);
  assert.ok(tails.every((t) => t.end - t.start <= 5 + 1e-6));
  assert.equal(tails[0].start, 9);
  assert.ok(Math.abs(tails.at(-1).end - tl.outLen) < 0.01);
  await app.close();
});

test('NL-3：客户稿子短——成片截在配音结束 + 1 秒；稿子超长——续拍最多 60 秒、多出来的记下来提醒', async () => {
  const { applyVoiceTimeline } = await import('../src/pipeline/timeline.js');
  const app = await boot('3', { scriptText: '短短一句。', D: 20 });
  const { db, services: S } = app.ctx;
  db.run("UPDATE projects SET storyboard=json_set(storyboard,'$.timeline',json(?)) WHERE id=?", JSON.stringify({ custom: true, mode: 'cut', cutAt: 6, s0: 0.5 }), 'prj_nl');
  const put = (lines, voice) => { db.run('DELETE FROM scripts'); db.run('INSERT INTO scripts(id,project_id,version,lines,title,hashtags,voice,created_at) VALUES(?,?,?,?,?,?,?,?)', newId(), 'prj_nl', 1, JSON.stringify(lines), '', '[]', JSON.stringify({ lines: voice }), T); };
  let k = 0; const newId = () => `scr_${++k}`;
  put([{ index: 0, text: '短短一句。', custom: true, start: 0.5, end: 1.5 }], [{ index: 0, duration: 1.2, key: 'k', hash: 'h', start: 0.5 }]);
  let f = applyVoiceTimeline(S, 'prj_nl');
  assert.equal(f.tailSec, 0);
  assert.ok(Math.abs(f.outLen - (0.5 + 1.2 + 1)) < 0.01, `说完就收：${f.outLen}`);
  // 超长：要续拍 90 秒 → 只做 60 秒
  db.run("UPDATE projects SET storyboard=json_set(storyboard,'$.timeline',json(?)) WHERE id=?", JSON.stringify({ custom: true, mode: 'extend', s0: 0.5 }), 'prj_nl');
  put([{ index: 0, text: '很长很长。', custom: true }], [{ index: 0, duration: 109.5, key: 'k', hash: 'h', start: 0.5 }]);
  f = applyVoiceTimeline(S, 'prj_nl');
  assert.equal(f.tailSec, 60);
  assert.ok(f.overSec > 19, `超出的记下来：${f.overSec}`); // 最后一段先多生成 10 秒（copyExtendMax），再续拍 60 秒
  const tails = db.all("SELECT * FROM segments WHERE project_id='prj_nl' AND kind='tail'");
  assert.equal(tails.length, 12, '60 秒 / 每截 5 秒');
  const { projectView } = await import('../src/routes/index.js');
  const v = await projectView(S, 'prj_nl');
  assert.equal(v.scriptPlan.warn, 'max');
  assert.ok(['model', 'plan'].includes(v.textMode), '用客户稿子的作品：字由模型画或系统加');
  assert.ok(v.segments.some((s) => s.kind === 'tail'));
  await app.close();
});

test('NL-4：片尾续拍段——从上一段尾帧首帧续拍、单独扣费、做完就绪；提示词照首帧的字幕样式', async () => {
  const app = await boot('4', { scriptText: '一句话。', D: 4 });
  const { db, services: S, queue } = app.ctx;
  const { synthImage } = await import('@lj/media');
  const img = await synthImage(join(mkdtempSync(join(tmpdir(), 'lj-nlimg-')), 'last.jpg'), { color: 'pink', width: 180, height: 320 });
  await S.putFile('acc/acc_nl/seg0_last.jpg', img);
  db.run("INSERT INTO candidates(id,segment_id,project_id,round,slot,provider,status,last_frame_key,created_at,updated_at,quality) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'cand_0', 'seg_0', 'prj_nl', 0, 0, 'mock', 'succeeded', 'acc/acc_nl/seg0_last.jpg', T, T, 'preview');
  db.run("UPDATE segments SET status='preview_ready', chosen_candidate_id='cand_0' WHERE id='seg_0'");
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,clip_key,has_face,part,updated_at,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'seg_t', 'prj_nl', 1, 4, 6.4, 2.4, 'pending', '[]', null, 0, '片尾续拍', T, 'tail');
  db.run("UPDATE projects SET storyboard=json_set(storyboard,'$.timeline',json(?)) WHERE id=?", JSON.stringify({ custom: true, mode: 'extend', s0: 0.5, final: { outLen: 6.4, tailSec: 2.4 } }), 'prj_nl');
  db.run('INSERT INTO scripts(id,project_id,version,lines,title,hashtags,created_at) VALUES(?,?,?,?,?,?,?)', 'scr_4', 'prj_nl', 1, JSON.stringify([{ index: 0, text: '一句话的结尾在续拍里说完', custom: true, start: 3, end: 5.5 }]), '', '[]', T);
  const { makeContext, YieldSignal } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const llm0 = S.llm; S.llm = async (c, task, ...r) => (task === 'qc' ? { productScore: 0.9, faceScore: 0.9, defectScore: 0.9, hardFail: false, issues: [], summary: 'ok' } : llm0(c, task, ...r));
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_nl', projectId: 'prj_nl', payload: { projectId: 'prj_nl', segmentId: 'seg_t' } });
  let res;
  for (let i = 0; i < 40; i++) {
    try { res = await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id))); break; }
    catch (e) { if (!(e instanceof YieldSignal)) throw e; await new Promise((r) => setTimeout(r, 300)); }
  }
  assert.equal(res?.tail, true, JSON.stringify(res));
  const seg = db.get("SELECT * FROM segments WHERE id='seg_t'");
  assert.equal(seg.status, 'preview_ready');
  const c = db.get("SELECT * FROM candidates WHERE segment_id='seg_t'");
  const req = JSON.parse(c.request);
  assert.equal(req.tail, true);
  assert.equal(req.firstFrameKey, 'acc/acc_nl/seg0_last.jpg', '从上一段尾帧续拍');
  assert.equal(req.durationSec, 3, '2.4 秒 → 生成 3 秒（整秒），合成时剪到 2.4');
  assert.match(req.prompt, /从首帧自然延续/);
  assert.match(req.prompt, /沿用首帧原来的字体、颜色/);
  assert.match(req.prompt, /续拍里说完/, '这一截要说的字幕写进提示词');
  assert.ok(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_nl' AND label LIKE '%片尾续拍%'").n >= 1, '单独扣费');
  await app.close();
});

test('NL-5：模型写字提示——带上这段的新字幕，样式照原片；没有客户稿子时照旧', async () => {
  const { modelTextPrompt, subsInSegment } = await import('../src/pipeline/texts.js');
  const subs = subsInSegment([{ text: '第一句', start: 1, end: 3 }, { text: '别的段', start: 9, end: 10 }], { start: 0, end: 5, duration: 5 });
  assert.deepEqual(subs.map((x) => x.text), ['第一句']);
  const t = modelTextPrompt([{ action: 'keep', style: '标题', text: '显瘦神裙', relStart: 0, relEnd: 2, box: { x: 0.1, y: 0.1, w: 0.8, h: 0.1 } }], { subs, styleRef: '@视频1' });
  assert.match(t, /沿用@视频1原来的字体、颜色、描边、底框、位置和出现方式/);
  assert.match(t, /花字「显瘦神裙」/);
  assert.match(t, /字幕「第一句」/);
  assert.match(modelTextPrompt([], {}), /不要出现任何文字/, '老路径不变');
});

test('NL-6：片尾续拍检查不合格（变形）就换一次重做，最多再做 2 次，挑分最高的一版', async () => {
  const app = await boot('6', { scriptText: '一句话。', D: 4 });
  const { db, services: S, queue } = app.ctx;
  const { synthImage } = await import('@lj/media');
  const img = await synthImage(join(mkdtempSync(join(tmpdir(), 'lj-nlimg6-')), 'last.jpg'), { color: 'pink', width: 180, height: 320 });
  await S.putFile('acc/acc_nl/seg0_last.jpg', img);
  db.run("INSERT INTO candidates(id,segment_id,project_id,round,slot,provider,status,last_frame_key,created_at,updated_at,quality) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'cand_0', 'seg_0', 'prj_nl', 0, 0, 'mock', 'succeeded', 'acc/acc_nl/seg0_last.jpg', T, T, 'preview');
  db.run("UPDATE segments SET status='preview_ready', chosen_candidate_id='cand_0' WHERE id='seg_0'");
  // 配音已排好每句时间（口播作品要等这一步才开始生成，2026-12-18）
  { const sb = JSON.parse(db.get("SELECT storyboard FROM projects WHERE id='prj_nl'").storyboard); sb.timeline = { ...(sb.timeline || { custom: true }), final: sb.timeline?.final || { speechEnd: 5, outLen: 6, tailSec: 2, at: T } }; db.run("UPDATE projects SET storyboard=? WHERE id='prj_nl'", JSON.stringify(sb)); }
  db.run("INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,clip_key,has_face,part,updated_at,kind) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'seg_t', 'prj_nl', 1, 4, 6, 2, 'pending', '[]', null, 0, '片尾续拍', T, 'tail');
  const scores = [0.3, 0.82, 0.5];
  let n = 0;
  const llm0 = S.llm; S.llm = async (c, task, ...r) => (task === 'qc' ? { productScore: scores[n], faceScore: scores[n], defectScore: scores[n++], hardFail: false, issues: [], summary: '' } : llm0(c, task, ...r));
  const { makeContext, YieldSignal } = await import('../src/queue/index.js');
  const { renderSegmentHandler } = await import('../src/pipeline/render.js');
  const job = queue.enqueue({ type: 'render_segment', accountId: 'acc_nl', projectId: 'prj_nl', payload: { projectId: 'prj_nl', segmentId: 'seg_t' } });
  let res;
  for (let i = 0; i < 60; i++) {
    try { res = await renderSegmentHandler(S).run(makeContext(queue, queue.get(job.id))); break; }
    catch (e) { if (!(e instanceof YieldSignal)) throw e; await new Promise((r) => setTimeout(r, 250)); }
  }
  const cands = db.all("SELECT id, score FROM candidates WHERE segment_id='seg_t' ORDER BY round");
  assert.equal(cands.length, 2, '第 1 版 30 分不合格 → 重做 1 次，第 2 版 82 分合格就停');
  assert.equal(res.chosen, cands[1].id);
  assert.equal(db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id='prj_nl' AND label LIKE '%片尾续拍%'").n, 2, '每次续拍各扣一笔');
  await app.close();
});
