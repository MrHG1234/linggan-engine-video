import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.js';
import { JobQueue, Worker } from '../src/queue/index.js';
import { AppError } from '@lj/shared';

const mk = () => { const db = openDb(null, { filename: ':memory:' }); return { db, q: new JobQueue(db, { leaseMs: 200 }) }; };
const until = async (fn, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)); } throw new Error('timeout'); };

test('入队幂等：同一 idempotencyKey 只创建一次', () => {
  const { q } = mk();
  const a = q.enqueue({ type: 't', idempotencyKey: 'k1', payload: { x: 1 } });
  const b = q.enqueue({ type: 't', idempotencyKey: 'k1', payload: { x: 2 } });
  assert.equal(a.id, b.id);
  assert.deepEqual(b.payload, { x: 1 });
});

test('领取是原子的：同一任务不会被领两次', () => {
  const { q } = mk();
  q.enqueue({ type: 't' });
  const c1 = q.claim(['t']);
  const c2 = q.claim(['t']);
  assert.ok(c1);
  assert.equal(c2, null);
  assert.equal(c1.status, 'running');
});

test('步骤检查点 + 崩溃续跑：已完成步骤不重复执行（外部任务不重复提交）', async () => {
  const { q } = mk();
  let submits = 0, polls = 0, crashOnce = true;
  const handlers = {
    gen: {
      run: async (ctx) => {
        const task = await ctx.step('submit', async () => { submits++; return { taskId: 'remote-1' }; });
        if (crashOnce) { crashOnce = false; throw Object.assign(new Error('模拟进程崩溃'), { retryable: true, retryDelayMs: 1 }); }
        polls++;
        return { taskId: task.taskId };
      },
    },
  };
  const job = q.enqueue({ type: 'gen', maxAttempts: 3 });
  const w = new Worker(q, handlers, { pollMs: 20, log: { error() {} } });
  // fail() 的退避最少 1ms*2^0
  w.start();
  await until(() => q.get(job.id).status === 'succeeded');
  await w.stop();
  assert.equal(submits, 1, '提交只发生一次');
  assert.equal(polls, 1);
  assert.deepEqual(q.get(job.id).result, { taskId: 'remote-1' });
});

test('租约过期回收：running 且租约过期的任务回到 queued', async () => {
  const { q } = mk();
  const job = q.enqueue({ type: 't' });
  q.claim(['t']);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(q.recoverExpired(), 1);
  assert.equal(q.get(job.id).status, 'queued');
});

test('不可重试错误直接失败；可重试错误按次数重试', async () => {
  const { q } = mk();
  const a = q.enqueue({ type: 'a', maxAttempts: 3 });
  q.claim(['a']);
  q.fail(a.id, new AppError('INSUFFICIENT_CREDITS', '积分不足'));
  assert.equal(q.get(a.id).status, 'failed');
  const b = q.enqueue({ type: 'b', maxAttempts: 2 });
  q.claim(['b']);
  q.fail(b.id, new Error('网络抖动'));
  assert.equal(q.get(b.id).status, 'queued');
  assert.equal(q.get(b.id).attempts, 1);
  q.db.run('UPDATE jobs SET run_after=0 WHERE id=?', b.id);
  q.claim(['b']);
  q.fail(b.id, new Error('网络抖动'));
  assert.equal(q.get(b.id).status, 'failed');
});

test('yield 让出槽位后从检查点继续；waitFor 进入 waiting，resume 后完成', async () => {
  const { q } = mk();
  let runs = 0;
  const handlers = {
    poll: { run: async (ctx) => { runs++; const n = (ctx.getStep('n') || 0) + 1; ctx.setStep('n', n); if (n < 3) ctx.yield(10); return { n }; } },
    human: { run: async (ctx) => { if (!ctx.payload.picked) ctx.waitFor('等待人工挑选'); return { picked: ctx.payload.picked }; } },
  };
  const p = q.enqueue({ type: 'poll' });
  const h = q.enqueue({ type: 'human' });
  const w = new Worker(q, handlers, { pollMs: 10, log: { error() {} } });
  w.start();
  await until(() => q.get(p.id).status === 'succeeded' && q.get(h.id).status === 'waiting');
  assert.equal(runs, 3);
  q.resume(h.id, { picked: 'c2' });
  await until(() => q.get(h.id).status === 'succeeded');
  await w.stop();
  assert.deepEqual(q.get(h.id).result, { picked: 'c2' });
});

test('子任务扇出与等待；取消级联', async () => {
  const { q } = mk();
  const handlers = {
    parent: { run: async (ctx) => {
      await ctx.step('fanout', async () => { for (let i = 0; i < 3; i++) ctx.enqueueChild({ type: 'child', payload: { i }, idempotencyKey: `${ctx.job.id}:c${i}` }); return true; });
      const kids = ctx.waitChildren(10);
      return { sum: kids.reduce((s, k) => s + k.result.v, 0) };
    } },
    child: { concurrency: 2, run: async (ctx) => ({ v: ctx.payload.i + 1 }) },
  };
  const p = q.enqueue({ type: 'parent' });
  const w = new Worker(q, handlers, { pollMs: 10, log: { error() {} } });
  w.start();
  await until(() => q.get(p.id).status === 'succeeded');
  await w.stop();
  assert.deepEqual(q.get(p.id).result, { sum: 6 });
  assert.equal(q.children(p.id).length, 3);

  const p2 = q.enqueue({ type: 'parent' });
  q.enqueue({ type: 'child', parentId: p2.id, payload: { i: 0 } });
  q.cancel(p2.id);
  assert.equal(q.get(p2.id).status, 'cancelled');
  assert.ok(q.children(p2.id).every((c) => c.status === 'cancelled'));
});
