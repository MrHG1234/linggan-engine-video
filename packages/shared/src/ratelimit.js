// 限流 + 退避（客户端平台适配器用；服务端调用外部 API 也可用）
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const jitter = (min, max) => min + Math.random() * (max - min);

/**
 * 最小间隔限流器：两次动作之间至少 minGapMs（加随机抖动），并支持「风控退避」——
 * 触发风控信号后，间隔按倍数放大，一段时间无异常后逐步恢复。
 */
export class PaceLimiter {
  constructor({ minGapMs = 3000, maxGapMs = 7000, maxBackoff = 8, now = () => Date.now(), sleepFn = sleep } = {}) {
    Object.assign(this, { minGapMs, maxGapMs, maxBackoff, now, sleepFn });
    this.last = 0;
    this.factor = 1;
    this.okStreak = 0;
    this.queue = Promise.resolve();
  }
  /** 排队执行 fn，保证间隔 */
  run(fn) {
    const p = this.queue.then(async () => {
      const gap = jitter(this.minGapMs, this.maxGapMs) * this.factor;
      const wait = this.last + gap - this.now();
      if (wait > 0) await this.sleepFn(wait);
      try { return await fn(); } finally { this.last = this.now(); }
    });
    this.queue = p.catch(() => {});
    return p;
  }
  /** 遇到风控信号（验证码/空结果/频繁）调用 */
  penalize() { this.factor = Math.min(this.maxBackoff, this.factor * 2); this.okStreak = 0; }
  /** 正常结果调用，连续 5 次正常后退避减半 */
  reward() { if (++this.okStreak >= 5 && this.factor > 1) { this.factor = Math.max(1, this.factor / 2); this.okStreak = 0; } }
}

/** 指数退避重试；shouldRetry(err) 返回 false 时立即抛出 */
export async function retry(fn, { retries = 3, baseMs = 1000, maxMs = 30000, shouldRetry = () => true, onRetry = () => {}, sleepFn = sleep } = {}) {
  let attempt = 0;
  for (;;) {
    try { return await fn(attempt); } catch (e) {
      if (attempt >= retries || !shouldRetry(e)) throw e;
      const ms = Math.min(maxMs, baseMs * 2 ** attempt) * jitter(0.8, 1.2);
      onRetry(e, attempt, ms);
      await sleepFn(ms);
      attempt++;
    }
  }
}

export function backoffMs(attempt, baseMs = 30000, maxMs = 600000) {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}
