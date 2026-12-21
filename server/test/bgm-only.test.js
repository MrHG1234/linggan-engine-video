// 2026-12-15 客户反馈：选的是「只有 BGM 的视频」，系统却硬塞了一段配音。
//
// 根因不是配音本身，而是「有没有人在讲话」这件事一直没被判断：
//   storyboard.source.hasAudio 只代表「视频有音轨」——只有背景音乐的爆款一样有音轨；
//   ASR 会把音乐里糊出来的声音认成一句话（实测：「Tell me if you're really don't make me.」）；
//   script.js 只要 transcript.sentences 非空就当成口播去改写，make.js 只要文案里有字就排配音。
//
// 这里守住三条：
//   1) speechVerdict：只有背景音乐时判「没有口播」（零碎一句 / 断断续续 / 语速离谱都不算口播）
//   2) write_script：判「没有口播」就写空文案，不调 LLM 生成口播
//   3) 下游不配音：flow.after('write_script') 不排 voice，make 跳过配音，已污染的旧文案被盖掉
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function setup(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-bgmonly${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S, queue } = app.ctx;
  const { makeContext } = await import('../src/queue/index.js');
  const { scriptHandler, latestScript } = await import('../src/pipeline/script.js');
  const { makeHandler } = await import('../src/pipeline/make.js');
  const T = Date.now();
  db.run("INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)", 'acc_bg', 'bg@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_bg', 'acc_bg', 'bg', '服饰鞋包', '自然流', '', 'douyin', 'assets', 0, '{}', 'making', T, T);
  const sb = (narration) => JSON.stringify({
    source: { durationSec: 14.6, width: 1080, height: 1920, fps: 30, hasAudio: true },
    // 实测被音乐糊出来的那一句
    transcript: { provider: 'paraformer', sentences: [{ start: 4.38, end: 8.94, text: "Tell me if you're really don't make me. ", words: [] }] },
    narration,
    shots: [], texts: [], segments: [],
    analysis: { structure: [] },
  });
  const run = (type, payload = {}) => {
    const job = queue.enqueue({ type, accountId: 'acc_bg', projectId: 'prj_bg', payload: { projectId: 'prj_bg', ...payload } });
    return { job, ctx: makeContext(queue, queue.get(job.id)) };
  };
  return { app, db, S, queue, run, sb, latestScript, scriptHandler, makeHandler };
}

test('BGM-ONLY-1：speechVerdict 判「只有背景音乐」，零碎一句不算口播', async () => {
  const { speechVerdict, SPEECH_JUDGE } = await import('../src/pipeline/analyze.js');
  const one = [{ start: 4.38, end: 8.94, text: "Tell me if you're really don't make me. " }];
  const v = speechVerdict(one, 14.627, { hasAudio: true });
  assert.equal(v.present, false, `4.6 秒里认出 1 句、占全片 31%，不该算口播：${JSON.stringify(v)}`);
  assert.ok(v.reason.length > 0);
  // 阈值都是显式常量，方便真片抽检后调
  assert.ok(SPEECH_JUDGE.singleMinCoverage > 0.31);

  // 真的在说话：3 句、占了七成、每秒 4~5 个字 → 有口播
  const talk = [
    { start: 0.2, end: 2.6, text: '你是不是也一直挑不到合适的裙子' },
    { start: 2.8, end: 6.2, text: '今天教你三秒看出好坏' },
    { start: 6.4, end: 9.8, text: '先看颜色再看上身效果' },
  ];
  const v2 = speechVerdict(talk, 10, { hasAudio: true });
  assert.equal(v2.present, true, JSON.stringify(v2));

  // 没有音轨 → 直接没有口播
  assert.equal(speechVerdict(talk, 10, { hasAudio: false }).present, false);
  assert.equal(speechVerdict([], 10, { hasAudio: true }).present, false);
});

test('BGM-ONLY-2：write_script 判「没有口播」就不生成口播文案，也不调用文案模型', async () => {
  const t = await setup('a');
  t.db.run('UPDATE projects SET storyboard=? WHERE id=?', t.sb({ present: false, reason: '只认出零碎一句，像是音乐里的声音' }), 'prj_bg');
  let llmCalls = 0;
  const llm0 = t.S.llm;
  t.S.llm = async (ctx, task, ...rest) => { if (task === 'script') llmCalls++; return llm0(ctx, task, ...rest); };
  const { job, ctx } = t.run('write_script');
  const r = await t.scriptHandler(t.S).run(ctx);
  assert.equal(r.lines, 0, '不生成任何口播句');
  assert.equal(r.noNarration, true);
  assert.equal(llmCalls, 0, '既然没人讲话，就不该花钱让模型写口播');
  const sc = t.latestScript(t.S, 'prj_bg');
  assert.deepEqual(sc.lines, [], '文案是空的');
  assert.match(sc.checks.note, /没有人讲话|无口播|背景音乐/);
  await t.app.close();
});

test('BGM-ONLY-3：下游不排配音 —— 不是靠「文案里有没有字」来判断', async () => {
  const t = await setup('b');
  t.db.run('UPDATE projects SET storyboard=? WHERE id=?', t.sb({ present: false, reason: '只认出零碎一句，像是音乐里的声音' }), 'prj_bg');
  // 模拟已经被旧逻辑污染：库里存着一句口播文案
  t.db.run("INSERT INTO scripts(id,project_id,version,lines,title,hashtags,fogg,checks,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'scr_bad', 'prj_bg', 1, JSON.stringify([{ index: 0, start: 4.38, end: 8.94, original: 'Tell me…', text: '我准备好啦，这条白裙子真的让我一眼心动！', role: '钩子' }]), '', '[]', null, '{}', Date.now());
  const flow = t.S.flow;
  // 走真实推进钩子：write_script 成功后会自动排 voice，这里必须被拦住
  await flow.after('write_script', { project_id: 'prj_bg', parent_id: null }, {});
  const voiceJobs = t.db.all("SELECT id FROM jobs WHERE project_id='prj_bg' AND type='voice'");
  assert.equal(voiceJobs.length, 0, `没人讲话就不该排配音，实际排了 ${voiceJobs.length} 个`);
  // 被污染的旧文案要被一版空文案盖掉，下游（合成/对口型）读到的就是空的
  const sc = t.latestScript(t.S, 'prj_bg');
  assert.ok(sc.version > 1, '写入了新的一版文案');
  assert.deepEqual(sc.lines, [], `旧的口播文案必须被盖掉：${JSON.stringify(sc.lines)}`);
  await t.app.close();
});

test('BGM-ONLY-4：make 不配音（配音子任务不会被创建）', async () => {
  const t = await setup('c');
  t.db.run('UPDATE projects SET storyboard=? WHERE id=?', t.sb({ present: false, reason: '只认出零碎一句，像是音乐里的声音' }), 'prj_bg');
  t.db.run("INSERT INTO scripts(id,project_id,version,lines,title,hashtags,fogg,checks,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
    'scr_bad2', 'prj_bg', 1, JSON.stringify([{ index: 0, start: 4.38, end: 8.94, original: 'Tell me…', text: '我准备好啦，这条白裙子真的让我一眼心动！', role: '钩子' }]), '', '[]', null, '{}', Date.now());
  const { ctx } = t.run('make');
  // make 会等子任务；这里只验「有没有排配音」，跑到等 render 就结束
  const p = t.makeHandler(t.S).run(ctx).catch((e) => e);
  await new Promise((r) => setTimeout(r, 150));
  const types = t.db.all("SELECT DISTINCT type FROM jobs WHERE project_id='prj_bg'").map((x) => x.type);
  assert.ok(!types.includes('voice'), `make 不该排配音：${types.join(',')}`);
  void p;
  await t.app.close();
});

test('BGM-ONLY-SING：唱的歌词不算口播（字慢、一句拖很长）；正常语速的口播照旧算', async () => {
  const { speechVerdict, SPEECH_JUDGE } = await import('../src/pipeline/analyze.js');
  // 12-17 实测：古风 BGM 被认成 1 句、3.7~14.8 秒、每秒 2 个字，旧规则判成口播 → 硬配音
  const song = speechVerdict([{ start: 3.7, end: 14.78, text: '忽然像满地残花，残零散卷，梦入泥沙，奈何桥畔无影梦。' }], 14.79, { hasAudio: true });
  assert.equal(song.present, false, JSON.stringify(song));
  assert.match(song.reason, /歌词|唱歌/);
  // 好几句、押韵、每秒 2 个多字的童谣式 BGM
  const kids = speechVerdict([{ start: 0, end: 6, text: '小小的你怎么看到惹人爱' }, { start: 6.5, end: 12, text: '一个表情都值得期待' }], 13, { hasAudio: true });
  assert.equal(kids.present, false, JSON.stringify(kids));
  // 一句拖 9 秒、每秒 3 个字：也像唱
  const longLine = speechVerdict([{ start: 0, end: 9, text: '一二三四五六七八九十一二三四五六七八九十一二三四五六七' }], 10, { hasAudio: true });
  assert.equal(longLine.present, false, JSON.stringify(longLine));
  // 正常带货口播：每秒 4~5 个字，一句几秒
  const talk = speechVerdict([{ start: 0.2, end: 3.0, text: '姐妹们这条裙子真的太显瘦了' }, { start: 3.2, end: 6.4, text: '腰这里是收的上身特别好看' }, { start: 6.6, end: 9.8, text: '喜欢的赶紧点下面小黄车' }], 10, { hasAudio: true });
  assert.equal(talk.present, true, JSON.stringify(talk));
  assert.ok(SPEECH_JUDGE.singRate < 3.5);
});
