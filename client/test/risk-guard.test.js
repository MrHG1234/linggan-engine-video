// 风控状态机 + 信号识别
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ERR } from '@lj/shared';
import { RiskGuard, classifySignal, COOLDOWN_LEVELS_MS, LEVEL_RESET_MS } from '../src/adapters/common/risk-guard.js';
import { memoryStore } from '../src/adapters/common/throttle.js';

const MIN = 60e3, H = 3600e3;
function mk(extra = {}) {
  const c = { t: 1_700_000_000_000 };
  const changes = [];
  const store = memoryStore();
  const g = new RiskGuard({ store, key: 'douyin:a', now: () => c.t, onChange: (s) => changes.push(s), ...extra });
  return { c, g, store, changes };
}

test('classifySignal：页面文本/HTTP/接口/空结果分类', () => {
  assert.equal(classifySignal({ text: '请完成下列验证后继续' }), 'captcha');
  assert.equal(classifySignal({ text: '拖动滑块完成拼图' }), 'captcha');
  assert.equal(classifySignal({ text: 'CAPTCHA' }), 'captcha');
  assert.equal(classifySignal({ text: '扫码登录' }), 'login');
  assert.equal(classifySignal({ text: '登录已失效，请重新登录' }), 'login');
  assert.equal(classifySignal({ text: '操作太频繁，请稍后再试' }), 'frequent');
  assert.equal(classifySignal({ text: '访问过于频繁' }), 'frequent');
  assert.equal(classifySignal({ httpStatus: 429 }), 'frequent');
  assert.equal(classifySignal({ httpStatus: 403 }), 'http_risk');
  assert.equal(classifySignal({ apiStatus: 8, apiBody: { status_msg: '触发风控' } }), 'http_risk');
  assert.equal(classifySignal({ apiStatus: 8, apiBody: { status_msg: 'other' } }), null);
  assert.equal(classifySignal({ apiStatus: 0, apiBody: { status_msg: 'risk' } }), null);
  assert.equal(classifySignal({ emptyStreak: 3 }), 'empty_anomaly');
  assert.equal(classifySignal({ emptyStreak: 1 }), 'transient');
  assert.equal(classifySignal({ httpStatus: 500 }), null);
  assert.equal(classifySignal({ text: '正常的页面内容' }), null);
  assert.equal(classifySignal(), null);
  // 优先级：验证 > 登录 > 频繁
  assert.equal(classifySignal({ text: '安全验证 扫码登录 操作频繁' }), 'captcha');
  assert.equal(classifySignal({ text: '请先登录 操作频繁' }), 'login');
});

test('初始 normal，check 不抛', () => {
  const { g } = mk();
  g.check();
  assert.deepEqual(g.status(), { state: 'normal', level: 0, cooldownUntil: null, reason: '', reasonText: '' });
});

test('transient：返回 retry，不改变状态', () => {
  const { g } = mk();
  assert.equal(g.signal('transient', '偶发空结果'), 'retry');
  assert.equal(g.status().state, 'normal');
  assert.equal(g.status().level, 0);
  assert.equal(g.s.history.length, 1);
});

test('冷却升级：24 小时内 10 分钟 → 30 分钟 → 2 小时（封顶）', () => {
  assert.deepEqual(COOLDOWN_LEVELS_MS, [10 * MIN, 30 * MIN, 2 * H]);
  const { c, g } = mk();
  const expect = [10 * MIN, 30 * MIN, 2 * H, 2 * H];
  for (const [i, ms] of expect.entries()) {
    const t = c.t;
    assert.equal(g.signal(i % 2 ? 'empty_anomaly' : 'frequent'), 'cooldown');
    const st = g.status();
    assert.equal(st.state, 'cooldown');
    assert.equal(st.level, Math.min(i + 1, 3));
    assert.equal(st.cooldownUntil, t + ms);
    assert.throws(() => g.check(), (e) => e.code === ERR.RISK_CONTROL && /冷却/.test(e.message));
    c.t += ms; // 到期
    assert.equal(g.status().state, 'normal');
    g.check();
    c.t += MIN;
  }
});

test('冷却中再来信号：cooldownUntil 只延长不缩短', () => {
  const { c, g } = mk();
  g.signal('frequent'); // 10min
  g.signal('frequent'); // 30min（从现在算）
  const until = g.status().cooldownUntil;
  assert.equal(until, c.t + 30 * MIN);
  assert.equal(g.status().reasonText, '抖音提示操作有点频繁');
});

test('超过 24 小时没有信号：等级重置，再次从 10 分钟开始', () => {
  assert.equal(LEVEL_RESET_MS, 24 * H);
  const { c, g } = mk();
  g.signal('frequent'); c.t += 10 * MIN;
  g.signal('frequent'); c.t += 30 * MIN;
  assert.equal(g.status().level, 2);
  c.t += 24 * H + 1;
  assert.equal(g.status().level, 0); // tick 里重置
  const t = c.t;
  g.signal('http_risk');
  assert.equal(g.status().level, 1);
  assert.equal(g.status().cooldownUntil, t + 10 * MIN);
});

test('24 小时内不重置等级（未到 24h 安静期）', () => {
  const { c, g } = mk();
  g.signal('frequent');
  c.t += 23 * H;
  assert.equal(g.status().state, 'normal');
  assert.equal(g.status().level, 1);
  g.signal('frequent');
  assert.equal(g.status().level, 2);
});

test('验证信号 → paused_verify：无计时器，时间流逝也不恢复，resolved 后恢复', () => {
  const { c, g } = mk();
  assert.equal(g.signal('captcha'), 'paused_verify');
  const st = g.status();
  assert.equal(st.state, 'paused_verify');
  assert.equal(st.cooldownUntil, null);
  assert.equal(st.level, 0);
  assert.equal(st.reasonText, '抖音弹出了安全验证');
  c.t += 7 * 24 * H;
  assert.equal(g.status().state, 'paused_verify');
  assert.throws(() => g.check(), (e) => e.code === ERR.NEED_VERIFY);
  g.resolved();
  assert.equal(g.status().state, 'normal');
  assert.equal(g.status().reason, '');
  g.check();
});

test('登录信号 → paused_login：等待用户，check 抛 NO_LOGIN', () => {
  const { c, g } = mk();
  assert.equal(g.signal('login'), 'paused_login');
  c.t += 3 * H;
  assert.throws(() => g.check(), (e) => e.code === ERR.NO_LOGIN);
  assert.equal(g.status().cooldownUntil, null);
  g.resolved();
  g.check();
});

test('resolved 不会提前结束冷却', () => {
  const { g } = mk();
  g.signal('frequent');
  g.resolved();
  assert.equal(g.status().state, 'cooldown');
});

test('externalCooldown：节流触发，不提升等级', () => {
  const { c, g } = mk();
  g.externalCooldown('throttle_search', c.t + H);
  const st = g.status();
  assert.equal(st.state, 'cooldown');
  assert.equal(st.level, 0);
  assert.equal(st.reasonText, '本小时搜索次数已到保护上限');
  assert.throws(() => g.check(), (e) => e.code === ERR.RISK_CONTROL);
  c.t += H;
  g.check();
});

test('状态持久化到 store：新实例读回；onChange 被调用', () => {
  const { g, store, changes, c } = mk();
  g.signal('frequent');
  assert.ok(changes.length >= 1);
  assert.equal(changes.at(-1).state, 'cooldown');
  const g2 = new RiskGuard({ store, key: 'douyin:a', now: () => c.t });
  assert.equal(g2.status().state, 'cooldown');
  assert.equal(g2.status().level, 1);
  const g3 = new RiskGuard({ store, key: 'douyin:b', now: () => c.t });
  assert.equal(g3.status().state, 'normal');
});

test('history 最多保留 50 条，detail 截断 200 字', () => {
  const { g } = mk();
  for (let i = 0; i < 60; i++) g.signal('transient', 'x'.repeat(300));
  assert.equal(g.s.history.length, 50);
  assert.equal(g.s.history[0].detail.length, 200);
});
