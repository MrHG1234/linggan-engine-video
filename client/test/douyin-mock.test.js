// 用 mock 浏览器跑真实的抖音适配器：search → openDetail（不启动真实浏览器、不联网）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ERR } from '@lj/shared';
import { makeFakeChromium } from '../src/adapters/mock/fake-browser.js';
import { DouyinAdapter } from '../src/adapters/douyin/index.js';
import { Throttle, memoryStore } from '../src/adapters/common/throttle.js';
import { RiskGuard } from '../src/adapters/common/risk-guard.js';
import { DetailCache } from '../src/adapters/common/detail-cache.js';
import { makeRng } from '../src/adapters/common/human.js';

function setup({ limits = {}, chromiumOpts = {}, interact = null } = {}) {
  const store = memoryStore();
  const chromium = makeFakeChromium({ timeScale: 0.001, videoDir: join(tmpdir(), 'lj-client-test-mock-videos'), ...chromiumOpts });
  const throttle = new Throttle({ limits: { minGapMs: 0, maxGapMs: 0, actionsPerMin: 1000, searchesPerHour: 100, findsPerDay: 100, ...limits }, store });
  const risk = new RiskGuard({ store, key: 'douyin:t1' });
  const cache = new DetailCache({ store });
  const ad = new DouyinAdapter({ account: { id: 't1', profileDir: join(tmpdir(), 'lj-client-test-profile-unused') }, throttle, risk, cache, chromium, interact });
  ad.humanOpts = { rng: makeRng(1), cursorFactory: () => { throw new Error('mock'); } };
  ad.netTimeoutMs = 400;
  return { ad, chromium, risk, cache, throttle };
}

test('mock：search 返回去掉图文后的视频条目，openDetail 读详情并写缓存', async (t) => {
  const { ad, chromium, cache } = setup();
  t.after(() => ad.close());
  const r = await ad.search('手镯');
  assert.equal(chromium.state.keyword, '手镯');
  assert.equal(chromium.state.searches, 1);
  assert.ok(r.items.length > 0);
  assert.equal(r.items.length + r.filteredImagePosts, 10);
  assert.ok(r.items.every((it) => it.type === 'video' && it.platform === 'douyin'));
  assert.equal(r.hasMore, true);
  const id = r.items[0].id;
  assert.ok(cache.get('douyin', id));

  const d = await ad.openDetail(id);
  assert.equal(d.id, id);
  assert.equal(d.detailRead, true);
  assert.ok(d.video.playUrl.includes(id));
  assert.equal(chromium.state.detailOpen, null); // 看完关闭回到列表
  // 第二次直接用缓存，不再打开
  const again = await ad.openDetail(id);
  assert.deepEqual(again, d);
  assert.equal(again.detailRead, true);
  assert.equal(ad.risk.status().state, 'normal');
});

test('mock：搜索每小时上限触发 → 抛 RISK_CONTROL，风控进入外部冷却（不升级）', async (t) => {
  const { ad, risk } = setup({ limits: { searchesPerHour: 1 } });
  t.after(() => ad.close());
  await ad.search('手镯');
  await assert.rejects(ad.search('耳环'), (e) => e.code === ERR.RISK_CONTROL && e.details.state === 'cooldown');
  assert.equal(risk.status().reason, 'throttle_search');
  assert.equal(risk.status().level, 0);
});

test('mock：搜索后弹出验证码 → 交给用户（interact）→ 拖动解决后继续拿到结果', async (t) => {
  const calls = [];
  const interact = async ({ kind, page, isResolved }) => {
    calls.push(kind);
    assert.equal(await isResolved(), false);
    await page.mouse.down(); await page.mouse.move(100, 100); await page.mouse.move(260, 100); await page.mouse.up();
    return isResolved();
  };
  const { ad, risk } = setup({ chromiumOpts: { captchaAfterSearches: 1 }, interact });
  t.after(() => ad.close());
  const r = await ad.search('手镯');
  assert.deepEqual(calls, ['captcha']);
  assert.ok(r.items.length > 0);
  assert.equal(risk.status().state, 'normal');
});

test('mock：没有 interact 时遇到验证码 → 抛 NEED_VERIFY，风控停在 paused_verify', async (t) => {
  const { ad, risk } = setup({ chromiumOpts: { captchaAfterSearches: 1 } });
  t.after(() => ad.close());
  await assert.rejects(ad.search('手镯'), (e) => e.code === ERR.NEED_VERIFY);
  assert.equal(risk.status().state, 'paused_verify');
  assert.throws(() => risk.check(), (e) => e.code === ERR.NEED_VERIFY);
});

test('验证弹窗被关掉后：下次用这个号先再弹一次验证，处理完接着做（不会一直卡在「等待验证」）', async (t) => {
  let asked = 0, solveIt = false;
  const interact = async ({ isResolved }) => { asked++; if (!solveIt) return false; chromium.state.captcha = false; return isResolved(); };
  const { ad, chromium, risk } = setup({ chromiumOpts: { captchaAfterSearches: 1 }, interact });
  t.after(() => ad.close());
  await assert.rejects(ad.search('手镯'), (e) => e.code === ERR.NEED_VERIFY); // 用户关掉了弹窗
  assert.equal(risk.status().state, 'paused_verify');
  solveIt = true;
  const r = await ad.search('玉镯');
  assert.ok(r.items.length > 0);
  assert.equal(asked, 2, '第二次使用时又弹了一次验证');
  assert.equal(risk.status().state, 'normal');
});

test('后台模式：浏览器窗口在屏幕外；mock 浏览器没有窗口时摆放是安全的空操作', async (t) => {
  const { launchOptions } = await import('../src/adapters/common/stealth.js');
  const o = launchOptions({ background: true, preferBundled: true, bundledChromium: '/x/Chromium' }).options;
  assert.ok(o.args.includes('--window-position=-32000,-32000'));
  assert.equal(o.executablePath, '/x/Chromium');
  const { ad } = setup();
  t.after(() => ad.close());
  await ad.ensureSession();
  assert.equal(await ad.placeWindow({ left: 0, top: 0, width: 400, height: 400 }), false);
});
