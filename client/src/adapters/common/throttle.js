// 全局节流（所有平台共用）：每账号每分钟动作数、每小时搜索数、每日找对标次数、同账号单会话。
// 计数持久化到 store（JSON 文件），重启不清零。默认值见 DECISIONS D23/D30（以用户无感为准，偏保守）。
import { AppError, ERR, sleep as realSleep, jitter } from '@lj/shared';

export const THROTTLE_DEFAULTS = { actionsPerMin: 6, searchesPerHour: 15, findsPerDay: 10, minGapMs: 3000, maxGapMs: 7000 };

export class Throttle {
  constructor({ limits = {}, store = memoryStore(), now = () => Date.now(), sleep = realSleep, rng = Math.random } = {}) {
    this.limits = { ...THROTTLE_DEFAULTS, ...limits };
    Object.assign(this, { store, now, sleep, rng });
    this.locks = new Map();
    this.lastAction = new Map();
  }
  key(account, kind) { return `${account}:${kind}`; }
  events(account, kind, windowMs) {
    const t = this.now();
    const all = (this.store.get(this.key(account, kind)) || []).filter((x) => t - x < windowMs);
    this.store.set(this.key(account, kind), all);
    return all;
  }
  record(account, kind) { const k = this.key(account, kind); this.store.set(k, [...(this.store.get(k) || []), this.now()]); }

  /** 浏览器动作：超过每分钟上限就等待（不报错，用户无感）；并保证最小随机间隔 */
  async action(account) {
    for (;;) {
      const ev = this.events(account, 'action', 60e3);
      if (ev.length < this.limits.actionsPerMin) break;
      await this.sleep(60e3 - (this.now() - ev[0]) + 200);
    }
    const last = this.lastAction.get(account) || 0;
    const gap = this.limits.minGapMs + this.rng() * (this.limits.maxGapMs - this.limits.minGapMs);
    const wait = last + gap - this.now();
    if (wait > 0) await this.sleep(wait);
    this.lastAction.set(account, this.now());
    this.record(account, 'action');
  }
  /** 搜索：超过每小时上限 → 抛 THROTTLED（附预计可用时间），由上层决定等待或换号 */
  search(account) {
    const ev = this.events(account, 'search', 3600e3);
    if (ev.length >= this.limits.searchesPerHour) {
      const retryAt = ev[0] + 3600e3;
      throw new AppError(ERR.RISK_CONTROL, '本小时搜索次数已达保护上限', { details: { reason: 'throttle_search', cooldownUntil: retryAt } });
    }
    this.record(account, 'search');
  }
  /** 找对标会话：每日上限 + 同账号同时只允许一个 */
  beginFind(account, sessionId) {
    const holder = this.locks.get(account);
    if (holder && holder !== sessionId) throw new AppError(ERR.BAD_INPUT, '这个抖音号正在执行另一个找对标任务，请稍后');
    if (!holder) {
      const ev = this.events(account, 'find', 86400e3);
      if (ev.length >= this.limits.findsPerDay) throw new AppError(ERR.RISK_CONTROL, '今日找对标次数已达保护上限', { details: { reason: 'throttle_find', cooldownUntil: ev[0] + 86400e3 } });
      this.record(account, 'find');
      this.locks.set(account, sessionId);
    }
  }
  endFind(account, sessionId) { if (this.locks.get(account) === sessionId) this.locks.delete(account); }
  stats(account) {
    return { actionsLastMin: this.events(account, 'action', 60e3).length, searchesLastHour: this.events(account, 'search', 3600e3).length, findsToday: this.events(account, 'find', 86400e3).length, limits: this.limits };
  }
}

export function memoryStore() { const m = new Map(); return { get: (k) => m.get(k), set: (k, v) => m.set(k, v) }; }
export function fileStore(file, fs) {
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) {}
  let timer = null;
  const flush = () => { try { fs.writeFileSync(file, JSON.stringify(data)); } catch (_) {} };
  return { get: (k) => data[k], set: (k, v) => { data[k] = v; clearTimeout(timer); timer = setTimeout(flush, 500); }, flush };
}
