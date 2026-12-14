// 全局节流：每分钟动作、每小时搜索、每日找对标、同账号单会话、持久化
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ERR } from '@lj/shared';
import { Throttle, THROTTLE_DEFAULTS, memoryStore, fileStore } from '../src/adapters/common/throttle.js';

/** 假时钟：sleep 只推进时间，不真等 */
function clock(start = 1_700_000_000_000) {
  const c = { t: start, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.sleeps.push(ms); c.t += ms; };
  return c;
}
const mk = (limits = {}, c = clock(), store = memoryStore(), rng = () => 0.5) => ({ c, th: new Throttle({ limits, store, now: c.now, sleep: c.sleep, rng }) });

test('默认参数', () => {
  assert.deepEqual(THROTTLE_DEFAULTS, { actionsPerMin: 6, searchesPerHour: 15, findsPerDay: 10, minGapMs: 3000, maxGapMs: 7000 });
  const { th } = mk({ searchesPerHour: 3 });
  assert.equal(th.limits.searchesPerHour, 3);
  assert.equal(th.limits.actionsPerMin, 6);
});

test('action：首个动作不等待，之后保证 min~max 随机间隔', async () => {
  const { c, th } = mk({}, clock(), memoryStore(), () => 0.5);
  await th.action('a');
  assert.deepEqual(c.sleeps, []);
  await th.action('a');
  assert.deepEqual(c.sleeps, [5000]); // 3000 + 0.5 * 4000
  // 已经过去足够久就不等
  c.t += 10_000;
  await th.action('a');
  assert.deepEqual(c.sleeps, [5000]);
  // 不同账号互不影响
  await th.action('b');
  assert.deepEqual(c.sleeps, [5000]);
});

test('action：超过每分钟上限就等到最早一条出窗口（不抛错）', async () => {
  const { c, th } = mk({ actionsPerMin: 3, minGapMs: 0, maxGapMs: 0 });
  const t0 = c.t;
  for (let i = 0; i < 3; i++) await th.action('a');
  assert.equal(c.t, t0);
  assert.equal(th.stats('a').actionsLastMin, 3);
  await th.action('a');
  assert.deepEqual(c.sleeps, [60_200]);
  assert.equal(c.t, t0 + 60_200);
  assert.equal(th.stats('a').actionsLastMin, 1);
});

test('search：每小时上限 → 抛 RISK_CONTROL 并附 cooldownUntil；窗口过去后恢复', () => {
  const { c, th } = mk({ searchesPerHour: 2 });
  const t0 = c.t;
  th.search('a');
  c.t += 1000;
  th.search('a');
  assert.throws(() => th.search('a'), (e) => {
    assert.equal(e.code, ERR.RISK_CONTROL);
    assert.equal(e.details.reason, 'throttle_search');
    assert.equal(e.details.cooldownUntil, t0 + 3600e3);
    return true;
  });
  th.search('b'); // 其他账号不受影响
  c.t = t0 + 3600e3 + 1;
  th.search('a');
  assert.equal(th.stats('a').searchesLastHour, 2);
});

test('beginFind：同账号单会话锁；同一会话可重入且不重复计数；endFind 释放', () => {
  const { th } = mk();
  th.beginFind('a', 's1');
  th.beginFind('a', 's1');
  assert.equal(th.stats('a').findsToday, 1);
  assert.throws(() => th.beginFind('a', 's2'), (e) => e.code === ERR.BAD_INPUT);
  th.beginFind('b', 's2'); // 其他账号可以
  th.endFind('a', 's2'); // 不是持有者，不释放
  assert.throws(() => th.beginFind('a', 's2'));
  th.endFind('a', 's1');
  th.beginFind('a', 's2');
  assert.equal(th.stats('a').findsToday, 2);
});

test('beginFind：每日上限 → RISK_CONTROL(throttle_find)，24 小时后恢复', () => {
  const { c, th } = mk({ findsPerDay: 2 });
  const t0 = c.t;
  for (const s of ['s1', 's2']) { th.beginFind('a', s); th.endFind('a', s); c.t += 1000; }
  assert.throws(() => th.beginFind('a', 's3'), (e) => {
    assert.equal(e.code, ERR.RISK_CONTROL);
    assert.equal(e.details.reason, 'throttle_find');
    assert.equal(e.details.cooldownUntil, t0 + 86400e3);
    return true;
  });
  assert.equal(th.locks.has('a'), false); // 失败不占锁
  c.t = t0 + 86400e3 + 1;
  th.beginFind('a', 's3');
  assert.equal(th.stats('a').findsToday, 2); // t0 那次已出窗口，t0+1s 那次还在 + 本次
});

test('计数持久化：fileStore 写到临时目录，重启（新实例）不清零', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lj-throttle-test-'));
  try {
    const file = join(dir, 'throttle.json');
    const c = clock();
    const s1 = fileStore(file, fs);
    const th1 = new Throttle({ limits: { searchesPerHour: 2 }, store: s1, now: c.now, sleep: c.sleep });
    th1.search('a'); th1.search('a');
    s1.flush();
    assert.ok(fs.existsSync(file));
    const th2 = new Throttle({ limits: { searchesPerHour: 2 }, store: fileStore(file, fs), now: c.now, sleep: c.sleep });
    assert.equal(th2.stats('a').searchesLastHour, 2);
    assert.throws(() => th2.search('a'), (e) => e.code === ERR.RISK_CONTROL);
    // 损坏文件 → 空数据，不抛错
    fs.writeFileSync(file, '{oops');
    const s3 = fileStore(file, fs);
    assert.equal(s3.get('x'), undefined);
    s1.flush(); s3.flush();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
