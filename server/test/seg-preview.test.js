// 2026-12-15 客户反馈：分段做出来了，但「分段出来的视频没法预览」。
//
// 根因在前端入口而不是接口：Making.jsx 的分段预览原来要求「这段已经有生成视频」才能打开
// （onClick={v?.videoUrl && ['done','new'].includes(k) ? ... : undefined}），
// SegPreview 第一行就是 if (!seg || !video) return null —— 还没做的段 / 没做出来的段，
// 连「原片里的这一段」都看不了。而这段原片片段（segments.clip_key）其实早就切好了。
//
// 这里守两层：
//   1) 接口：每个段都带 clipUrl（不管有没有生成过）
//   2) 前端：打开条件只看「有没有原片片段」，预览弹窗在没生成视频时默认播原片并说明
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectView } from '../src/routes/index.js';

const T = Date.now();
const rd = (f) => readFileSync(new URL(`../../web/src/${f}`, import.meta.url), 'utf8');

async function setup(tag) {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), `lj-segpv${tag}-`));
  process.env.PROVIDER_MODE = 'mock';
  process.env.LJ_SKIP_DOTENV = '1';
  const { createApp } = await import('../src/app.js');
  const app = await createApp({}, { startWorker: false });
  const { db, services: S } = app.ctx;
  db.run('INSERT INTO accounts(id,email,name,password_hash,role,credits,industry,created_at) VALUES(?,?,?,?,?,?,?,?)', 'acc_pv', 'pv@example.com', '店', 'x', 'merchant', 100000, JSON.stringify(['服饰鞋包']), T);
  db.run("INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'prj_pv', 'acc_pv', 'pv', '服饰鞋包', '自然流', '', 'douyin', 'make', 0, '{}', 'making', T, T);
  db.run('UPDATE projects SET storyboard=? WHERE id=?', JSON.stringify({ source: { durationSec: 14.6 }, shots: [], texts: [] }), 'prj_pv');
  const seg = (idx, start, end, status, clipKey) => db.run(
    'INSERT INTO segments(id,project_id,idx,start,end,duration,status,shot_indexes,contract,clip_key,has_face,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    `seg_pv${idx}`, 'prj_pv', idx, start, end, end - start, status, '[]', '{}', clipKey, 0, T,
  );
  seg(0, 0, 4.4, 'pending', 'acc/acc_pv/proj/prj_pv/segments/sem_00.mp4');   // 还没开始
  seg(1, 4.4, 14.6, 'failed', 'acc/acc_pv/proj/prj_pv/segments/sem_01.mp4'); // 没做出来
  return { app, db, S };
}

test('SEGPV-1：还没做 / 没做出来的段，也带原片这段的 clipUrl', async () => {
  const t = await setup('a');
  const v = await projectView(t.S, 'prj_pv');
  assert.equal(v.segments.length, 2);
  for (const s of v.segments) {
    assert.ok(s.clipUrl, `第 ${s.index + 1} 段（${s.status}）要有原片片段地址，否则客户根本看不到这一段`);
  }
  assert.equal(v.segments[0].status, 'pending');
  assert.equal(v.segments[0].previews.length, 0, '还没做的段没有生成视频');
  assert.equal(v.segments[1].status, 'failed');
  await t.app.close();
});

test('SEGPV-2：前端打开预览只看原片片段，不再依赖生成视频', () => {
  const m = rd('pages/work/Making.jsx');
  // 段卡：只要切出了原片片段就能点开
  assert.ok(m.includes('const canOpen = !!s.clipUrl || !!v?.videoUrl;'), '段卡入口要按 clipUrl 判断');
  assert.ok(!/onClick=\{v\?\.videoUrl && \['done', 'new'\]\.includes\(k\)/.test(m), '不再要求「已生成」才能点开');
  // 弹窗：没有生成视频时也能开，默认播原片
  assert.ok(!/if \(!seg \|\| !video\) return null;/.test(m), 'SegPreview 不能因为没生成视频就整个返回空');
  assert.ok(m.includes("const hasGen = !!video?.videoUrl;"));
  assert.ok(m.includes("if (!seg || (!video && !hasClip)) return null;"));
  assert.ok(m.includes('原片这一段'), '没生成时明确告诉客户播的是原片这一段');
  // 还能从卡片上直接「看原片这段」
  assert.ok(m.includes('看原片这段'));
});
