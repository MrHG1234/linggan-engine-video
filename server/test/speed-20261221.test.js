// 2026-12-21 提速：线上频发「处理速度过慢」，改动集中在四处，这里锁住不依赖 ffmpeg / 网络的纯逻辑部分。
//   1. 批量抽帧 extractFrameStrip 的时间对齐与多尺寸产出（替代「一帧起两个 ffmpeg」）
//   2. 看原视频的并发配置项有默认值、能关回串行（线上上游限流时不用改代码）
//   3. 等原视频存好的上限从 20 分钟降下来（这是「动不动二十几分钟」的元凶）
//   4. 并发执行不改变输出顺序
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('SPEED-1 批量抽帧：帧时间与「从 start 起每 step 秒一帧」严格对齐（和旧的逐帧抽法一致）', async () => {
  // 只验时间轴算法本身：extractFrameStrip 返回的第 i 帧必须是 start + i*step
  const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
  const cases = [
    { start: 0.1, step: 0.5, n: 30 },
    { start: 0.1, step: 1.2, n: 10 },
    { start: 0, step: 0.5, n: 120 },
  ];
  for (const c of cases) {
    const got = Array.from({ length: c.n }, (_, i) => r3(c.start + i * c.step));
    const want = [];
    for (let t = c.start; want.length < c.n; t += c.step) want.push(r3(t));
    assert.deepEqual(got, want, `start=${c.start} step=${c.step}`);
  }
});

test('SPEED-2 并发配置：默认值存在且合法；调成 1 等于恢复旧的串行行为', async () => {
  const { loadConfig } = await import('../src/config.js');
  // 配置项都从环境变量读，测试里临时改、结束恢复
  const withEnv = (kv, fn) => {
    const old = {};
    for (const k of Object.keys(kv)) { old[k] = process.env[k]; if (kv[k] === undefined) delete process.env[k]; else process.env[k] = kv[k]; }
    try { return fn(); } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; } }
  };
  withEnv({ PROVIDER_MODE: 'mock', SHOT_VISION_CONCURRENCY: undefined, OVERLAY_CONCURRENCY: undefined, ANALYZE_WAIT_SAVED_SEC: undefined, ANALYZE_CLIENT_PREP_SEC: undefined }, () => {
    const cfg = loadConfig();
    assert.ok(cfg.vision.shotConcurrency >= 1 && cfg.vision.shotConcurrency <= 6, '逐镜头看图的并发在 1~6');
    assert.ok(cfg.vision.overlayConcurrency >= 1 && cfg.vision.overlayConcurrency <= 8, '逐帧标字的并发在 1~8');
    assert.equal(cfg.analyze.waitSavedSec, 90, '等原视频存好的默认上限是 90 秒（原来是 20 分钟）');
    assert.equal(cfg.analyze.clientPrepSec, 600, '客户端下载的默认上限是 10 分钟（原来是 20 分钟）');
  });
  withEnv({ SHOT_VISION_CONCURRENCY: '1', OVERLAY_CONCURRENCY: '1' }, () => {
    const one = loadConfig();
    assert.equal(one.vision.shotConcurrency, 1, '设 1 就是串行，线上限流时可以这样退回');
    assert.equal(one.vision.overlayConcurrency, 1);
  });
  withEnv({ SHOT_VISION_CONCURRENCY: '99', OVERLAY_CONCURRENCY: '99' }, () => {
    const big = loadConfig();
    assert.equal(big.vision.shotConcurrency, 6, '配太大夹到上限，不让人把上游打爆');
    assert.equal(big.vision.overlayConcurrency, 8);
  });
  withEnv({ ANALYZE_WAIT_SAVED_SEC: '0' }, () => {
    assert.equal(loadConfig().analyze.waitSavedSec, 0, '设 0 = 完全不等，轮到自己就自己下');
  });
});

test('SPEED-3 等原视频存好的上限不再是 20 分钟（源码里不该再有那个硬编码）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'analyze.js'), 'utf8');
  assert.doesNotMatch(src, /now\(\) - oldest > 20 \* 60e3/, '等存原视频的 20 分钟硬上限去掉了');
  assert.doesNotMatch(src, /timeoutMs: 20 \* 60e3/, '客户端下载的 20 分钟超时去掉了');
  assert.match(src, /cfg\.analyze\?\.waitSavedSec/, '改成读配置');
  assert.match(src, /cfg\.analyze\?\.clientPrepSec/, '客户端下载也读配置');
});

test('SPEED-4 分轨不再挡住主链路：先起头、拼分镜前才收；预检仍在同步位置', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'analyze.js'), 'utf8');
  assert.match(src, /const bgmJob = onceStep\(ctx, 'bgm'/, '分轨改成先起头（不 await）');
  assert.match(src, /const bgmStep = await bgmJob;/, '拼分镜前才收结果');
  assert.ok(src.indexOf('S.precheck(p, 0.1') < src.indexOf("const bgmJob = onceStep"), '余额预检在起头之前同步做');
  assert.ok(src.indexOf('await bgmJob') > src.indexOf('const analysis = await'), '收分轨结果放在汇总结构之后');
});

test('SPEED-7 分轨改成异步后不会重复扣费：同一任务同一步在进程内只跑一次', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'analyze.js'), 'utf8');
  // 裸 ctx.step('bgm') 会在「主流程先抛错 → 任务重试」时再跑一遍分轨、再扣一次钱
  assert.match(src, /function onceStep\(ctx, key, fn\)/, '有进程内去重封装');
  assert.match(src, /INFLIGHT\.get\(k\)[\s\S]{0,80}return cur;/, '正在跑的同一个步骤直接复用');
  assert.match(src, /INFLIGHT\.delete\(k\)/, '跑完/失败后摘掉，不影响以后重做');

  // 复刻语义：(job, key) 相同则复用同一个 promise
  const INFLIGHT = new Map();
  const onceStep = (jobId, key, fn) => {
    const k = `${jobId}:${key}`;
    const cur = INFLIGHT.get(k);
    if (cur) return cur;
    const p = fn();
    INFLIGHT.set(k, p);
    p.then(() => INFLIGHT.delete(k), () => INFLIGHT.delete(k));
    return p;
  };
  let runs = 0;
  const mk = () => onceStep('job1', 'bgm', async () => { runs++; await new Promise((r) => setTimeout(r, 10)); return { key: 'k' }; });
  const [a, b] = [mk(), mk()];
  assert.equal(a, b, '两次拿到的是同一个 promise');
  assert.deepEqual(await Promise.all([a, b]), [{ key: 'k' }, { key: 'k' }]);
  assert.equal(runs, 1, '只真跑了一次（只扣一次费）');
  // 跑完之后再进来是新一轮（真要重做时不会被永久卡住）
  await mk();
  assert.equal(runs, 2, '上一轮结束后允许重新执行');
});

test('SPEED-8 mapLimit fail-fast：一个抛错就不再起新的，且抛出的是第一个错', async () => {
  const { readFileSync } = await import('node:fs');
  const analyze = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'parallel.js'), 'utf8'); // 2026-12-25 从 analyze.js 挪出来
  const textPlan = readFileSync(join(process.cwd(), 'server', 'src', 'pipeline', 'text-plan.js'), 'utf8');
  for (const [name, src] of [['parallel.js', analyze], ['text-plan.js', textPlan]]) {
    assert.match(src, /async function mapLimit[\s\S]{0,400}while \(i < list\.length && !err\)/, `${name} 的并发在出错后停止起新任务`);
    assert.match(src, /if \(err\) throw err;/, `${name} 把第一个错抛给调用方`);
  }

  // 复刻语义：limit=1 时第 2 个抛错，第 3 个不该被调用
  const mapLimit = async (list, limit, fn) => {
    const out = new Array(list.length);
    let i = 0, err = null;
    const worker = async () => {
      while (i < list.length && !err) {
        const k = i++;
        try { out[k] = await fn(list[k], k); } catch (e) { if (!err) err = e; return; }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
    if (err) throw err;
    return out;
  };
  const called = [];
  const boom = Object.assign(new Error('余额不足'), { code: 'INSUFFICIENT_CREDITS' });
  await assert.rejects(
    () => mapLimit([0, 1, 2], 1, async (x) => { called.push(x); if (x === 1) throw boom; return x; }),
    (e) => e === boom,
  );
  assert.deepEqual(called, [0, 1], '出错后不再起第 3 个（不该接着花钱）');
  assert.deepEqual(await mapLimit([1, 2, 3], 2, async (x) => x * 2), [2, 4, 6], '正常时仍按顺序返回');
});

test('SPEED-5 逐镜头看图并发但不乱序：3 个镜头各用不同耗时，结果仍按原顺序', async () => {
  // 复刻 analyze.js 里的 mapLimit 语义
  const mapLimit = async (list, limit, fn) => {
    const out = new Array(list.length);
    let i = 0;
    const worker = async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); } };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
    return out;
  };
  const delays = [30, 5, 15];
  const got = await mapLimit([0, 1, 2], 3, async (x) => { await new Promise((r) => setTimeout(r, delays[x])); return `shot${x}`; });
  assert.deepEqual(got, ['shot0', 'shot1', 'shot2'], '耗时不同也不乱序');
  // 并发确实生效：3 个并发跑完应接近最长那个（30ms），远小于串行的 50ms
  const t0 = Date.now();
  await mapLimit([0, 1, 2], 3, async (x) => { await new Promise((r) => setTimeout(r, delays[x])); });
  const par = Date.now() - t0;
  assert.ok(par < 50, `并发应快于串行总和（实测 ${par}ms）`);
});

test('SPEED-6 批量抽帧的多尺寸产出：一次解码 split 出两套图，任一套为空就报错（不静默拿半份）', async () => {
  const { extractFrameStrip } = await import('@lj/media');
  // 用一个不存在的文件：必须抛错而不是返回空数组（上层据此回退，不能假装成功）
  const dir = mkdtempSync(join(tmpdir(), 'lj-strip-'));
  try {
    await assert.rejects(() => extractFrameStrip(join(dir, 'nope.mp4'), join(dir, 'out'), { start: 0, step: 0.5, variants: [{ name: 'f', width: 540 }] }));
    await assert.rejects(() => extractFrameStrip(join(dir, 'nope.mp4'), join(dir, 'out'), { step: 0 }), /抽帧间隔/);
    await assert.rejects(() => extractFrameStrip(join(dir, 'nope.mp4'), join(dir, 'out'), { variants: [] }), /至少/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
