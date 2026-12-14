// 积分规则（老板决策）：1 元 = 10 积分，按成本 × 2 扣；失败按上游退的比例全额退（含利润）；单条上限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, now } from '../src/db/index.js';
import { makeBilling, CUSTOMER_KIND } from '../src/billing/index.js';

function setup(cfgOver = {}) {
  const db = openDb(mkdtempSync(join(tmpdir(), 'lj-bill-')), { filename: ':memory:' });
  db.run("INSERT INTO accounts(id,email,password_hash,credits,created_at) VALUES('a1','a@x','h',0,?)", now());
  const billing = makeBilling(db, { billing: { creditPerYuan: 10, markup: 2, maxCreditsPerVideo: 0, ...cfgOver } });
  billing.grant('a1', 5000, '测试');
  return { db, billing };
}

test('成本 1 元 → 扣 20 积分；倍率可配', () => {
  const { billing } = setup();
  assert.equal(billing.toCredits(1), 20);
  const r = billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 2.5, kind: 'video', label: '第 1 段小样' });
  assert.equal(r.credits, 50);
  assert.equal(billing.balance('a1'), 4950);
  assert.equal(setup({ markup: 1.5 }).billing.toCredits(1), 15);
});

test('失败退还：按当初实际扣的积分等比例全额退（含利润），幂等不超退', () => {
  const { billing, db } = setup();
  const { costId } = billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 10, kind: 'video', label: '第 2 段小样' });
  assert.equal(billing.balance('a1'), 4800);
  assert.equal(billing.refund({ costId, ratio: 1 }), 200);
  assert.equal(billing.balance('a1'), 5000);
  assert.equal(billing.refund({ costId, ratio: 1 }), 0, '重复退不会多退');
  const l = db.all("SELECT * FROM credit_ledger WHERE kind='refund'");
  assert.equal(l.length, 1);
  assert.match(l[0].reason, /第 2 段小样/);
  // 上游只退一半成本 → 只退一半积分
  const c2 = billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 10, kind: 'video' }).costId;
  assert.equal(billing.refund({ costId: c2, refundYuan: 5 }), 100);
  assert.equal(billing.refund({ costId: c2, refundYuan: 10 }), 100, '之后上游补退剩下一半，再补 100');
  assert.equal(billing.projectCredits('p1'), 0);
});

test('积分取整：每笔向上取整；没有上游成本就不扣', () => {
  const { billing, db } = setup();
  assert.equal(billing.toCredits(0.012), 1);
  assert.equal(billing.toCredits(1.01), 21);
  assert.equal(billing.toCredits(0.1 + 0.2), 6, '浮点误差不会多扣');
  assert.equal(billing.toCredits(0), 0);
  const r = billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 0, kind: 'video' });
  assert.equal(r.credits, 0);
  assert.equal(db.all("SELECT * FROM credit_ledger WHERE kind='charge'").length, 0, '无成本不产生扣费流水');
  assert.ok(Number.isInteger(billing.balance('a1')));
});

test('余额检查只看这一笔；不够时提示「余额不足，充值后继续」；充值会回调续做', async () => {
  const { billing, db } = setup();
  db.run("UPDATE accounts SET credits=10 WHERE id='a1'");
  assert.doesNotThrow(() => billing.beforeSpend('a1', 0.5, '一段')); // 10 积分
  assert.throws(() => billing.beforeSpend('a1', 0.51, '一段'), (e) => e.code === 'INSUFFICIENT_CREDITS' && e.message === '余额不足，充值后继续');
  let called = null;
  billing.onGrant = (aid) => { called = aid; };
  billing.grant('a1', 100, '充值');
  await new Promise((r) => setImmediate(r));
  assert.equal(called, 'a1');
});

test('单条上限默认关闭；开启时超过才拦', () => {
  const { billing } = setup({ maxCreditsPerVideo: 1000 });
  billing.record({ accountId: 'a1', projectId: 'p1', costYuan: 45, kind: 'video' }); // 900 积分
  assert.throws(() => billing.beforeSpend('a1', 10, '高清成片', { projectId: 'p1' }), (e) => e.code === 'CREDIT_CAP' && /积分/.test(e.message) && !/元|成本/.test(e.message));
  assert.doesNotThrow(() => billing.beforeSpend('a1', 4, '一段', { projectId: 'p1' }));
  assert.throws(() => billing.beforeSpend('a1', 1000, '很多', {}), (e) => e.code === 'INSUFFICIENT_CREDITS');
});

test('客户视角的积分汇总只有积分和客户能懂的说明', () => {
  const { billing } = setup();
  const { costId } = billing.record({ accountId: 'a1', projectId: 'p1', provider: 'seedance', model: 'x', costYuan: 1, kind: 'video', label: '第 1 段小样' });
  billing.record({ accountId: 'a1', projectId: 'p1', provider: 'qwen', costYuan: 0.1, kind: 'text' });
  billing.refund({ costId, ratio: 1 });
  const c = billing.projectCredit('p1');
  assert.equal(c.used, 2);
  assert.equal(c.refunded, 20);
  assert.ok(!JSON.stringify(c).match(/seedance|qwen|yuan|成本/i));
  assert.deepEqual(c.items.map((i) => i.label).sort(), ['AI 分析与写文案', '第 1 段小样']);
});

test('P2 回归：存储和流量由平台承担，扣费流水里没有存储类 cost kind', () => {
  const SRC = fileURLToPath(new URL('../src', import.meta.url));
  const walk = (dir) => readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.js') ? [p] : []; });
  const kinds = new Set();
  for (const f of walk(SRC)) {
    const src = readFileSync(f, 'utf8');
    for (let i = src.indexOf('recordCost('); i !== -1; i = src.indexOf('recordCost(', i + 1)) {
      const m = src.slice(i, i + 800).match(/kind:\s*'([a-z_]+)'/);
      if (m) kinds.add(m[1]);
    }
  }
  assert.ok(kinds.size, '没扫到任何 recordCost 的 kind，扫描逻辑要跟着代码更新');
  const storageish = /storage|tos|traffic|bandwidth|cdn|oss|egress|disk|bucket|文件|流量|存储/i;
  assert.deepEqual([...kinds].filter((k) => storageish.test(k)), [], `出现了存储类扣费：${[...kinds].join('、')}`);
  for (const k of kinds) assert.ok(['asr', 'audio', 'image', 'lipsync', 'tts', 'video', 'vision', 'text', 'voice_clone'].includes(k), `未知的业务 kind：${k}`);
  // 客户能看到的扣费说明里也不该有存储/流量
  assert.ok(!Object.values(CUSTOMER_KIND).some((w) => /存储|流量|网盘/.test(w)));
});
