// 拟人参数：随机区间、打字延迟、分段滚动、观看时长夹在 4~20 秒；humanize 用假 page + 假 sleep，不真等
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HUMAN, makeRng, humanTiming, humanize } from '../src/adapters/common/human.js';

const inRange = (v, [a, b], msg) => assert.ok(v >= a && v <= b, `${msg ?? ''} ${v} 不在 [${a}, ${b}]`);
const seq = (...vals) => { let i = 0; return () => vals[i++ % vals.length]; };

test('makeRng：同种子可复现，输出在 [0,1)；无种子用 Math.random', () => {
  const a = makeRng(42), b = makeRng(42), c = makeRng(43);
  const xa = Array.from({ length: 20 }, a), xb = Array.from({ length: 20 }, b), xc = Array.from({ length: 20 }, c);
  assert.deepEqual(xa, xb);
  assert.notDeepEqual(xa, xc);
  for (const x of xa) assert.ok(x >= 0 && x < 1);
  assert.equal(makeRng(), Math.random);
});

test('hesitate / step / typeDelay 在参数区间内（种子随机 2000 次）', () => {
  const t = humanTiming({ rng: makeRng(7) });
  let longTails = 0, pauses = 0;
  for (let i = 0; i < 2000; i++) {
    inRange(t.hesitate(), HUMAN.hesitate, 'hesitate');
    const s = t.step();
    if (s > HUMAN.step[1]) { longTails++; inRange(s, HUMAN.longTail, 'longTail'); } else inRange(s, HUMAN.step, 'step');
    const d = t.typeDelay();
    if (d > HUMAN.typeChar[1]) pauses++;
    inRange(d, [HUMAN.typeChar[0], HUMAN.typeChar[1] + HUMAN.typePause[1]], 'typeDelay');
  }
  // 长停顿/打字停顿是小概率事件（8% / 6%），应出现但不多
  assert.ok(longTails > 50 && longTails < 320, `longTails=${longTails}`);
  assert.ok(pauses > 30 && pauses < 250, `pauses=${pauses}`);
});

test('区间边界：rng=0 取下界；rng 接近 1 取上界附近', () => {
  const lo = humanTiming({ rng: () => 0 });
  assert.equal(lo.hesitate(), 120);
  assert.equal(lo.step(), 3000); // rng()=0 < longTailProb → 长停顿下界
  assert.equal(lo.typeDelay(), 70 + 300); // 0 < typePauseProb → 加停顿
  const hi = humanTiming({ rng: () => 0.999999 });
  assert.ok(hi.hesitate() > 399 && hi.hesitate() <= 400);
  assert.ok(hi.step() > 1199 && hi.step() <= 1200);
  assert.ok(hi.typeDelay() > 219 && hi.typeDelay() <= 220);
});

test('clickPoint 落在元素中间 30%~70% 区域', () => {
  const t = humanTiming({ rng: makeRng(1) });
  const box = { x: 100, y: 200, width: 300, height: 50 };
  for (let i = 0; i < 500; i++) {
    const p = t.clickPoint(box);
    inRange(p.x, [100 + 300 * 0.3, 100 + 300 * 0.7], 'x');
    inRange(p.y, [200 + 50 * 0.3, 200 + 50 * 0.7], 'y');
  }
});

test('scrollPlan：3~6 段、每段幅度/间隔在区间内、偶尔反向回滚', () => {
  const t = humanTiming({ rng: makeRng(99) });
  let backs = 0;
  for (let i = 0; i < 1000; i++) {
    const dir = i % 2 ? -1 : 1;
    const plan = t.scrollPlan(dir);
    const fwd = plan.filter((s) => Math.sign(s.dy) === dir);
    const back = plan.filter((s) => Math.sign(s.dy) === -dir);
    assert.ok(fwd.length >= 3 && fwd.length <= 6, `segments=${fwd.length}`);
    assert.ok(back.length <= 1);
    for (const s of fwd) { inRange(Math.abs(s.dy), HUMAN.scrollDelta, 'dy'); inRange(s.gap, HUMAN.scrollGap, 'gap'); }
    if (back.length) { backs++; inRange(Math.abs(back[0].dy), HUMAN.scrollBack, 'back'); inRange(back[0].gap, [HUMAN.scrollGap[0] * 2, HUMAN.scrollGap[1] * 2]); assert.equal(plan.at(-1), back[0]); }
  }
  assert.ok(backs > 80 && backs < 250, `backs=${backs}`);
});

test('watchMs：视频时长 × 25%~60%，夹在 4~20 秒', () => {
  assert.equal(HUMAN.watchMin, 4000);
  assert.equal(HUMAN.watchMax, 20000);
  const lo = humanTiming({ rng: () => 0 }), hi = humanTiming({ rng: () => 0.999999 });
  assert.equal(lo.watchMs(5), 4000); // 5s*0.25 → 夹到 4s
  assert.equal(lo.watchMs(30), 7500);
  assert.equal(hi.watchMs(200), 20000); // 长视频 → 夹到 20s
  assert.equal(lo.watchMs(null), 4000); // 无时长按 15s 计：15*0.25=3.75s → 4s
  assert.ok(Math.abs(hi.watchMs(null) - 9000) < 1); // 15*0.6
  const r = humanTiming({ rng: makeRng(5) });
  for (const d of [0, 1, 8, 15, 30, 60, 120, 600]) for (let i = 0; i < 50; i++) inRange(r.watchMs(d), [4000, 20000], `d=${d}`);
});

function fakePage() {
  const ev = [];
  let input = '';
  const page = {
    ev,
    mouse: { move: async (x, y) => ev.push(['move', x, y]), down: async () => ev.push(['down']), up: async () => ev.push(['up']), wheel: async (_x, dy) => ev.push(['wheel', dy]) },
    keyboard: { type: async (ch) => { input += ch; ev.push(['type', ch]); } },
    waitForTimeout: () => { throw new Error('不应使用真实等待'); },
    locator: () => loc,
  };
  const loc = {
    waitFor: async () => {}, scrollIntoViewIfNeeded: async () => {},
    boundingBox: async () => ({ x: 10, y: 20, width: 100, height: 40 }),
    click: async () => ev.push(['click']),
    press: async (k) => { ev.push(['press', k]); if (k === 'Backspace') input = ''; },
    fill: async (v) => { input = v; }, inputValue: async () => input,
    first: () => loc,
  };
  page.input = () => input;
  return { page, loc };
}

test('humanize：无 ghost-cursor 时退回分段曲线移动；所有等待走注入的 sleep', async () => {
  const { page, loc } = fakePage();
  const sleeps = [];
  const h = await humanize(page, { rng: makeRng(3), sleep: async (ms) => { sleeps.push(ms); }, cursorFactory: () => { throw new Error('no cursor'); } });
  await h.clickLocator(loc);
  const moves = page.ev.filter((e) => e[0] === 'move');
  assert.ok(moves.length >= 12 && moves.length <= 22, `moves=${moves.length}`);
  const [, lx, ly] = moves.at(-1);
  inRange(lx, [10 + 30, 10 + 70]); inRange(ly, [20 + 12, 20 + 28]);
  assert.deepEqual(page.ev.slice(-2), [['down'], ['up']]);
  assert.ok(sleeps.every((ms) => ms >= 0 && ms < 10000));
});

test('humanize.typeInto：先清空再逐字输入，每字之后有打字延迟', async () => {
  const { page, loc } = fakePage();
  await loc.fill('旧内容');
  const sleeps = [];
  const h = await humanize(page, { rng: makeRng(11), sleep: async (ms) => { sleeps.push(ms); }, cursorFactory: () => ({ moveTo: async () => {} }) });
  await h.typeInto(loc, '和田玉');
  assert.equal(page.input(), '和田玉');
  const types = page.ev.filter((e) => e[0] === 'type').map((e) => e[1]);
  assert.deepEqual(types, ['和', '田', '玉']);
  assert.ok(page.ev.findIndex((e) => e[0] === 'press' && e[1] === 'Backspace') < page.ev.findIndex((e) => e[0] === 'type'));
});

test('humanize.scroll / watch：按计划滚动，观看时长夹在 4~20 秒', async () => {
  const { page } = fakePage();
  const sleeps = [];
  const h = await humanize(page, { rng: makeRng(21), sleep: async (ms) => { sleeps.push(ms); }, cursorFactory: () => ({ moveTo: async () => {} }) });
  await h.scroll(1);
  const wheels = page.ev.filter((e) => e[0] === 'wheel');
  assert.ok(wheels.length >= 3 && wheels.length <= 7);
  sleeps.length = 0;
  await h.watch(300);
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0], 20000);
  sleeps.length = 0;
  await h.watch(2);
  assert.equal(sleeps[0], 4000);
});
