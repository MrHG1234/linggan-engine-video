// 风控状态机（所有平台共用）。见 docs/ARCHITECTURE.md §12.3 / §12.5，参数 DECISIONS D25。
//   normal ──captcha──▶ paused_verify ──resolved──▶ normal
//   normal ──login───▶ paused_login  ──resolved──▶ normal
//   normal ──frequent/empty_anomaly/http_risk──▶ cooldown(10min/30min/2h) ──到期──▶ normal
//   transient（页面未加载/偶发空结果/网络错误）→ 不改变状态，调用方静默重试
import { AppError, ERR } from '@lj/shared';

export const COOLDOWN_LEVELS_MS = [10 * 60e3, 30 * 60e3, 2 * 3600e3];
export const LEVEL_RESET_MS = 24 * 3600e3;

const TEXT = {
  captcha: '抖音弹出了安全验证',
  login: '抖音登录已过期',
  frequent: '抖音提示操作有点频繁',
  empty_anomaly: '抖音连续返回空结果，疑似被限流',
  http_risk: '抖音接口返回了风控提示',
  throttle_search: '本小时搜索次数已到保护上限',
  throttle_find: '今日找对标次数已到保护上限',
};

export class RiskGuard {
  constructor({ store, key = 'default', now = () => Date.now(), levels = COOLDOWN_LEVELS_MS, onChange = () => {}, log = () => {} } = {}) {
    Object.assign(this, { store, key, now, levels, onChange, log });
    const saved = store?.get?.(`risk:${key}`);
    this.s = saved || { state: 'normal', level: 0, lastSignalAt: 0, cooldownUntil: 0, reason: '', history: [] };
  }
  save() { this.store?.set?.(`risk:${this.key}`, this.s); this.onChange(this.status()); }
  status() {
    this.tick();
    return { state: this.s.state, level: this.s.level, cooldownUntil: this.s.cooldownUntil || null, reason: this.s.reason, reasonText: TEXT[this.s.reason] || '' };
  }
  tick() {
    const t = this.now();
    if (this.s.state === 'cooldown' && t >= this.s.cooldownUntil) { this.s.state = 'normal'; this.log('冷却结束，恢复正常'); this.save(); }
    if (this.s.level > 0 && this.s.state === 'normal' && t - this.s.lastSignalAt > LEVEL_RESET_MS) { this.s.level = 0; this.save(); }
  }
  /** 动作前调用：非 normal 时抛出相应错误，任何自动动作都不会执行 */
  check() {
    this.tick();
    const st = this.s.state;
    if (st === 'normal') return;
    if (st === 'paused_verify') throw new AppError(ERR.NEED_VERIFY, '等待你完成抖音安全验证', { details: this.status() });
    if (st === 'paused_login') throw new AppError(ERR.NO_LOGIN, '等待你重新扫码登录抖音', { details: this.status() });
    if (st === 'cooldown') throw new AppError(ERR.RISK_CONTROL, `${TEXT[this.s.reason] || '平台限流'}，正在冷却`, { details: this.status() });
  }
  /** 上报风控信号，返回 'retry'（可静默重试）或新的状态 */
  signal(kind, detail = '') {
    const t = this.now();
    this.s.history = [...(this.s.history || []), { kind, detail: String(detail).slice(0, 200), at: t }].slice(-50);
    if (kind === 'transient') { this.save(); return 'retry'; }
    if (kind === 'captcha') { this.s.state = 'paused_verify'; this.s.reason = 'captcha'; }
    else if (kind === 'login') { this.s.state = 'paused_login'; this.s.reason = 'login'; }
    else {
      if (t - this.s.lastSignalAt > LEVEL_RESET_MS) this.s.level = 0;
      this.s.level = Math.min(this.s.level + 1, this.levels.length);
      this.s.state = 'cooldown';
      this.s.reason = kind;
      this.s.cooldownUntil = Math.max(this.s.cooldownUntil || 0, t + this.levels[this.s.level - 1]);
    }
    this.s.lastSignalAt = t;
    this.log(`风控信号：${kind}${detail ? `（${detail}）` : ''} → ${this.s.state}`);
    this.save();
    return this.s.state;
  }
  /** 外部限额（节流器）触发的冷却：不提升等级 */
  externalCooldown(reason, until) { this.s.state = 'cooldown'; this.s.reason = reason; this.s.cooldownUntil = until; this.save(); }
  /** 用户完成验证/登录后调用 */
  resolved() {
    if (this.s.state === 'paused_verify' || this.s.state === 'paused_login') { this.s.state = 'normal'; this.s.reason = ''; this.log('用户已处理，恢复正常'); this.save(); }
  }
}

/** 从页面文本/接口响应判断风控信号（纯函数，便于测试） */
export function classifySignal({ text = '', apiStatus = null, apiBody = null, emptyStreak = 0, httpStatus = 0 } = {}) {
  const t = String(text);
  if (/请完成(下列)?验证|安全验证|拖动滑块|滑块验证|验证码|captcha/i.test(t)) return 'captcha';
  if (/扫码登录|登录后查看|请先登录|登录已失效|登录过期/.test(t)) return 'login';
  if (/操作(太)?频繁|访问(过于)?频繁|请稍后再试|休息一下|too many requests/i.test(t) || httpStatus === 429) return 'frequent';
  if (apiStatus !== null && apiStatus !== 0 && /风控|频繁|risk|verify/i.test(JSON.stringify(apiBody || ''))) return 'http_risk';
  if (httpStatus >= 400 && httpStatus < 500) return 'http_risk';
  if (emptyStreak >= 3) return 'empty_anomaly';
  if (emptyStreak >= 1) return 'transient';
  return null;
}
