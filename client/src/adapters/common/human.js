// 拟人操作层（所有平台共用）。参数见 docs/DECISIONS.md D24/D30，来源：灵感引擎 human.js + 补充要求。
// 所有随机与等待可注入（测试用），默认用真实时间。
export const HUMAN = {
  hesitate: [120, 400],          // 点击前犹豫
  step: [400, 1200],             // 步骤之间停顿
  longTailProb: 0.08, longTail: [3000, 8000], // 偶尔「看内容」的长停顿
  typeChar: [70, 220], typePauseProb: 0.06, typePause: [300, 900],
  scrollSteps: [3, 6], scrollDelta: [80, 260], scrollBackProb: 0.15, scrollBack: [40, 120], scrollGap: [60, 220],
  watchRatio: [0.25, 0.6], watchMin: 4000, watchMax: 20000,
  clickArea: [0.3, 0.7],
};

export function makeRng(seed) {
  if (seed === undefined) return Math.random;
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

export function humanTiming({ rng = Math.random, p = HUMAN } = {}) {
  const between = ([a, b]) => a + rng() * (b - a);
  return {
    between,
    hesitate: () => between(p.hesitate),
    step: () => (rng() < p.longTailProb ? between(p.longTail) : between(p.step)),
    typeDelay: () => between(p.typeChar) + (rng() < p.typePauseProb ? between(p.typePause) : 0),
    clickPoint: (box) => ({ x: box.x + box.width * between(p.clickArea), y: box.y + box.height * between(p.clickArea) }),
    /** 多段不均匀滚动计划：[{dy, gap}]，偶尔回滚 */
    scrollPlan: (direction = 1) => {
      const n = Math.round(between(p.scrollSteps));
      const plan = [];
      for (let i = 0; i < n; i++) plan.push({ dy: direction * Math.round(between(p.scrollDelta)), gap: between(p.scrollGap) });
      if (rng() < p.scrollBackProb) plan.push({ dy: -direction * Math.round(between(p.scrollBack)), gap: between(p.scrollGap) * 2 });
      return plan;
    },
    /** 详情页「观看」时长：视频时长的一部分，限制在区间内 */
    watchMs: (durationSec) => {
      const base = (durationSec || 15) * 1000 * between(p.watchRatio);
      return Math.max(p.watchMin, Math.min(p.watchMax, base));
    },
  };
}

/**
 * 绑定到 Playwright page 的拟人操作。cursor 用 ghost-cursor（贝塞尔曲线），不可用时退回分段直线移动。
 */
export async function humanize(page, { rng = Math.random, sleep = (ms) => page.waitForTimeout(ms), cursorFactory } = {}) {
  const t = humanTiming({ rng });
  let cursor = null;
  try {
    const mk = cursorFactory || (await import('@playwright-labs/ghost-cursor')).createCursor;
    cursor = mk(page, { start: { x: 80 + rng() * 200, y: 80 + rng() * 120 } });
  } catch (_) { cursor = null; }
  let pos = { x: 100, y: 100 };
  async function moveTo(x, y) {
    if (cursor) { await cursor.moveTo({ x, y }); pos = { x, y }; return; }
    const steps = 12 + Math.round(rng() * 10);
    const cx = (pos.x + x) / 2 + (rng() - 0.5) * 160, cy = (pos.y + y) / 2 + (rng() - 0.5) * 160;
    for (let i = 1; i <= steps; i++) {
      const k = i / steps;
      const bx = (1 - k) ** 2 * pos.x + 2 * (1 - k) * k * cx + k ** 2 * x;
      const by = (1 - k) ** 2 * pos.y + 2 * (1 - k) * k * cy + k ** 2 * y;
      await page.mouse.move(bx, by);
      await sleep(6 + rng() * 14);
    }
    pos = { x, y };
  }
  const api = {
    timing: t,
    pause: (ms) => sleep(ms),
    step: () => sleep(t.step()),
    async clickLocator(locator) {
      await locator.waitFor({ state: 'visible', timeout: 10000 });
      await locator.scrollIntoViewIfNeeded().catch(() => {});
      const box = await locator.boundingBox();
      if (!box) { await locator.click({ delay: 60 + rng() * 60 }); await sleep(t.step()); return; }
      const pt = t.clickPoint(box);
      await moveTo(pt.x, pt.y);
      await sleep(t.hesitate());
      await page.mouse.down();
      await sleep(40 + rng() * 80);
      await page.mouse.up();
      await sleep(t.step());
    },
    click: (selector) => api.clickLocator(page.locator(selector).first()),
    /** 先清空并验证确实清空，再逐字输入 */
    async typeInto(locator, text) {
      await api.clickLocator(locator);
      for (let attempt = 0; attempt < 3; attempt++) {
        await locator.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A').catch(() => {});
        await sleep(80 + rng() * 120);
        await locator.press('Backspace').catch(() => {});
        await locator.fill('').catch(() => {});
        const v = await locator.inputValue().catch(() => '');
        if (!v) break;
      }
      for (const ch of String(text)) {
        await page.keyboard.type(ch);
        await sleep(t.typeDelay());
      }
      await sleep(300 + rng() * 500);
    },
    async scroll(direction = 1) {
      for (const s of t.scrollPlan(direction)) { await page.mouse.wheel(0, s.dy); await sleep(s.gap); }
      await sleep(t.step());
    },
    async watch(durationSec) { await sleep(t.watchMs(durationSec)); },
    async read() { await sleep(800 + rng() * 1200); if (rng() < 0.1) await sleep(1000 + rng() * 2000); },
  };
  return api;
}
