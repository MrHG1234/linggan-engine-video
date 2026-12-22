// 2026-12-22 计费并发竞争：在途预留（reserve/release）与 S.llm 并发预检，纯逻辑不依赖 ffmpeg / 网络。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, now } from '../src/db/index.js';
import { makeBilling } from '../src/billing/index.js';
import { makeServices } from '../src/services.js';

function setup({ credits = 100, maxCreditsPerVideo = 0 } = {}) {
  const db = openDb(mkdtempSync(join(tmpdir(), 'lj-optbill-')), { filename: ':memory:' });
  db.run("INSERT INTO accounts(id,email,password_hash,credits,created_at) VALUES('a1','a@x','h',0,?)", now());
  const billing = makeBilling(db, { billing: { creditPerYuan: 10, markup: 2, maxCreditsPerVideo } });
  billing.grant('a1', credits, '测试');
  return { db, billing };
}

const codeOf = (e) => e.code;

test('OPTBILL-1 余额只够 1 次：并行 5 个 reserve 只有 1 个通过，其余 INSUFFICIENT_CREDITS；release 后恢复', () => {
  const { billing } = setup({ credits: 1 }); // 1 积分；0.001 元 = 0.2 积分 → 向上取整 1 积分
  const handles = [];
  let pass = 0, insufficient = 0;
  for (let i = 0; i < 5; i++) {
    try { handles.push(billing.reserve('a1', 0.001, '并发调用')); pass++; }
    catch (e) { assert.equal(codeOf(e), 'INSUFFICIENT_CREDITS'); assert.equal(e.message, '余额不足，充值后继续'); insufficient++; }
  }
  assert.equal(pass, 1, '余额只够 1 次，只有 1 个通过');
  assert.equal(insufficient, 4);
  assert.equal(handles.length, 1);
  assert.equal(billing.pending('a1').account, 1, '在途预留记了 1 积分');
  assert.throws(() => billing.beforeSpend('a1', 0.001, '别的调用'), (e) => e.code === 'INSUFFICIENT_CREDITS', 'legacy 预检也看到在途预留');
  handles[0].release();
  handles[0].release(); // 幂等
  assert.equal(billing.pending('a1').account, 0, 'release 后在途归零');
  assert.equal(billing.beforeSpend('a1', 0.001, '后续调用'), 1, '后续调用恢复正常');
  const again = billing.reserve('a1', 0.001, '后续调用');
  assert.equal(again.need, 1);
  again.release();
});

test('OPTBILL-2 单条上限并发：cap 只够 1 次时并行 5 个只有 1 个通过，其余 CREDIT_CAP（details 兼容）；release 后恢复', () => {
  const { billing } = setup({ credits: 1000, maxCreditsPerVideo: 10 });
  const handles = [];
  let pass = 0, capErr = 0;
  for (let i = 0; i < 5; i++) {
    try { handles.push(billing.reserve('a1', 0.5, '第 1 段', { projectId: 'p1' })); pass++; } // 0.5 元 = 10 积分
    catch (e) {
      assert.equal(codeOf(e), 'CREDIT_CAP');
      assert.equal(e.details.need, 10);
      assert.equal(e.details.cap, 10);
      assert.equal(e.details.used, 0);
      assert.equal(e.details.pending, 10, 'details 额外说明在途占用');
      assert.match(e.message, /积分/);
      assert.ok(!/元|成本/.test(e.message), '文案不出现成本');
      capErr++;
    }
  }
  assert.equal(pass, 1);
  assert.equal(capErr, 4);
  assert.equal(billing.pending('a1', 'p1').project, 10);
  assert.throws(() => billing.beforeSpend('a1', 0.1, '后续', { projectId: 'p1' }), (e) => e.code === 'CREDIT_CAP', '在途占用计入 legacy cap 预检');
  handles[0].release();
  assert.equal(billing.pending('a1', 'p1').project, 0, 'release 后项目在途归零');
  assert.doesNotThrow(() => billing.reserve('a1', 0.5, '再来一次', { projectId: 'p1' }).release());
});

test('OPTBILL-3 成功 record 消耗预留、失败/抛错 release，均不重复扣减也不泄漏', () => {
  const { billing } = setup({ credits: 100 });
  const h = billing.reserve('a1', 0.5, '调用', { projectId: 'p1' }); // 10 积分
  const r = billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 0.3, kind: 'text', reservation: h }); // 6 积分
  assert.equal(r.credits, 6);
  h.release(); // 之后再 release 也不重复扣减
  assert.equal(billing.balance('a1'), 94);
  assert.deepEqual(billing.pending('a1', 'p1'), { account: 0, project: 0 });
  // 第二次正常调用不受影响
  assert.equal(billing.reserve('a1', 0.001, '后续').need, 1);
});

test('OPTBILL-4 legacy beforeSpend 不产生预留泄漏，只读在途占用', () => {
  const { billing } = setup({ credits: 100, maxCreditsPerVideo: 20 });
  for (let i = 0; i < 3; i++) billing.beforeSpend('a1', 0.5, '一次性预检', { projectId: 'p1' });
  assert.deepEqual(billing.pending('a1', 'p1'), { account: 0, project: 0 }, 'legacy 调用不留预留');
  assert.equal(billing.beforeSpend('a1', 0.5, '一次性预检'), 10, '返回值仍是 need 积分数字');
  assert.equal(billing.beforeSpend('', 0.5, '无账号'), 0, '无账号返回 0');
  const h = billing.reserve('a1', 0.5, '在途', { projectId: 'p1' });
  assert.throws(() => billing.beforeSpend('a1', 0.6, '一次性', { projectId: 'p1' }), (e) => e.code === 'CREDIT_CAP');
  h.release();
  assert.equal(billing.pending('a1', 'p1').project, 0);
});

function llmSetup({ credits }) {
  const { db, billing } = setup({ credits });
  const calls = [];
  let chatImpl = async () => ({ cost: { provider: 'mock', model: 'm', yuan: 0.001, usage: {} }, data: { ok: true }, text: 'ok' });
  const providers = {
    llm: { chat: (...a) => { calls.push(a); return chatImpl(...a); } },
    vision: { chat: (...a) => { calls.push(a); return chatImpl(...a); } },
    storage: {},
    visionModel: 'vm',
  };
  const queue = { on() {}, emit() {}, enqueue() {}, get() {}, cancel() {} };
  const bridge = { bus: { on() {} }, call: async () => {} };
  const cfg = { dataDir: mkdtempSync(join(tmpdir(), 'lj-optbill-svc-')), llm: { models: { analysis: 'm' } } };
  const S = makeServices({ cfg, db, queue, billing, bridge, providers });
  return { S, billing, calls, setChat: (fn) => { chatImpl = fn; } };
}

test('OPTBILL-5 S.llm 并发：余额只够 1 次时并行 5 个只有 1 个通过，其余 INSUFFICIENT_CREDITS；成功后预留归零且扣费事件不变', async () => {
  const { S, billing, calls } = llmSetup({ credits: 1 });
  const ctx = { job: { account_id: 'a1', project_id: 'p1', id: 'j1' } };
  const events = [];
  S.bus.on('acc:a1', (ev) => events.push(ev));
  const res = await Promise.allSettled(Array.from({ length: 5 }, () => S.llm(ctx, 'unknownPrompt', { __user: 'hi' })));
  const ok = res.filter((x) => x.status === 'fulfilled');
  const bad = res.filter((x) => x.status === 'rejected');
  assert.equal(ok.length, 1, '只有 1 个通过预检');
  assert.equal(bad.length, 4);
  for (const b of bad) assert.equal(b.reason.code, 'INSUFFICIENT_CREDITS');
  assert.equal(calls.length, 1, '只有一个真正调了上游');
  assert.equal(billing.balance('a1'), 0);
  assert.deepEqual(billing.pending('a1', 'p1'), { account: 0, project: 0 }, '成功 record 后预留归零');
  assert.equal(billing.projectCredits('p1'), 1);
  assert.deepEqual(events.filter((e) => e.type === 'credits'), [{ type: 'credits', projectId: 'p1', delta: -1 }], 'credits 事件不变');
});

test('OPTBILL-6 S.llm 失败（上游抛错 / recordCost 抛错）都释放预留，后续调用恢复', async () => {
  const { S, billing, setChat } = llmSetup({ credits: 10 });
  const ctx = { job: { account_id: 'a1', project_id: 'p1', id: 'j1' } };
  // 上游抛错
  setChat(async () => { throw new Error('upstream boom'); });
  await assert.rejects(() => S.llm(ctx, 'unknownPrompt', { __user: 'hi' }), /upstream boom/);
  assert.deepEqual(billing.pending('a1', 'p1'), { account: 0, project: 0 }, '上游失败后预留归零');
  assert.equal(billing.balance('a1'), 10, '失败不扣积分');
  // recordCost 抛错：S.recordCost 调 billing.record 抛错
  setChat(async () => ({ cost: { provider: 'mock', model: 'm', yuan: 0.001, usage: {} }, data: { ok: true } }));
  const origRecord = billing.record;
  billing.record = () => { throw new Error('db down'); };
  await assert.rejects(() => S.llm(ctx, 'unknownPrompt', { __user: 'hi' }), /db down/);
  assert.deepEqual(billing.pending('a1', 'p1'), { account: 0, project: 0 }, 'recordCost 抛错也释放预留');
  billing.record = origRecord;
  // 恢复正常
  const out = await S.llm(ctx, 'unknownPrompt', { __user: 'hi' });
  assert.deepEqual(out, { ok: true });
  assert.equal(billing.pending('a1', 'p1').account, 0);
  assert.equal(billing.balance('a1'), 9);
});

test('OPTBILL-7 S.llm 并发在 cap 下同样只放行够的（单条上限按在途预留计算）', async () => {
  const db = openDb(mkdtempSync(join(tmpdir(), 'lj-optbill-cap-')), { filename: ':memory:' });
  db.run("INSERT INTO accounts(id,email,password_hash,credits,created_at) VALUES('a1','a@x','h',0,?)", now());
  const billing = makeBilling(db, { billing: { creditPerYuan: 10, markup: 2, maxCreditsPerVideo: 10 } });
  billing.grant('a1', 1000, '测试');
  // 已有 6 积分实扣 → 只剩 4 积分余量，每次 S.llm 预留 1 积分：最多 4 个通过
  billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 0.3, kind: 'text' });
  let releaseChat;
  const gate = new Promise((r) => { releaseChat = r; });
  const providers = { llm: { chat: async () => { await gate; return { cost: { provider: 'mock', model: 'm', yuan: 0.001, usage: {} }, data: {} }; } }, vision: { chat: async () => ({}) }, storage: {} };
  const cfg = { dataDir: mkdtempSync(join(tmpdir(), 'lj-optbill-svc2-')), llm: { models: { analysis: 'm' } } };
  const S = makeServices({ cfg, db, queue: { on() {}, emit() {} }, billing, bridge: { bus: { on() {} }, call: async () => {} }, providers });
  const ctx = { job: { account_id: 'a1', project_id: 'p1', id: 'j1' } };
  const settledEarly = (p) => p.then((v) => ({ ok: true, v }), (e) => ({ ok: false, code: e.code }));
  const all = Array.from({ length: 6 }, () => settledEarly(S.llm(ctx, 'unknownPrompt', { __user: 'hi' })));
  // 让已通过预检的调用卡在上游，再发起第 7 个看 cap 拦截
  await new Promise((r) => setImmediate(r));
  const seventh = await settledEarly(S.llm(ctx, 'unknownPrompt', { __user: 'hi' }));
  assert.equal(seventh.code, 'CREDIT_CAP', '在途预留占满余量后新调用被单条上限拦截');
  releaseChat();
  const rs = await Promise.all(all);
  assert.equal(rs.filter((x) => x.ok).length, 4, '只有 4 个通过并完成');
  assert.equal(rs.filter((x) => !x.ok).length, 2);
  assert.deepEqual(billing.pending('a1', 'p1'), { account: 0, project: 0 });
});
