// 持久化任务队列（SQLite）。语义见 docs/ARCHITECTURE.md §5。
//  - 入队幂等（idempotency_key UNIQUE）
//  - 原子领取 + 租约 + 心跳；进程崩溃后租约过期自动回到 queued（续跑）
//  - 步骤检查点 ctx.step(key, fn)：已完成的步骤直接返回落盘结果（外部异步任务不重复提交）
//  - ctx.yield(ms)：让出 worker 槽位，稍后从检查点继续（适合长时间轮询外部任务）
//  - ctx.waitFor(reason)：进入 waiting，等待人工操作后 resume
//  - 失败指数退避重试；NonRetryable 直接失败；取消可级联到子任务
import { EventEmitter } from 'node:events';
import { hostname } from 'node:os';
import { id as newId, now, j } from '../db/index.js';
import { backoffMs, AppError, ERR } from '@lj/shared';

export class YieldSignal extends Error { constructor(ms, reason = '') { super('yield'); this.ms = ms; this.reason = reason; } }
export class WaitSignal extends Error { constructor(reason) { super('wait'); this.reason = reason; } }
export class CancelledError extends AppError { constructor() { super(ERR.CANCELLED, '任务已取消'); } }
export class NonRetryableError extends AppError { constructor(code, msg, opts) { super(code, msg, opts); this.nonRetryable = true; } }

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
export const isTerminal = (s) => TERMINAL.has(s);

export class JobQueue extends EventEmitter {
  constructor(db, { workerId = `${hostname()}:${process.pid}`, leaseMs = 60000 } = {}) {
    super();
    this.setMaxListeners(0);
    this.db = db;
    this.workerId = workerId;
    this.leaseMs = leaseMs;
  }

  row(r) {
    if (!r) return null;
    return { ...r, payload: j(r.payload, {}), result: j(r.result, null), cancel_requested: !!r.cancel_requested };
  }

  get(id) { return this.row(this.db.get('SELECT * FROM jobs WHERE id=?', id)); }

  enqueue({ type, payload = {}, accountId = null, projectId = null, parentId = null, idempotencyKey = null, maxAttempts = 3, priority = 0, runAfter = 0 }) {
    return this.db.tx(() => {
      if (idempotencyKey) {
        const ex = this.db.get('SELECT * FROM jobs WHERE idempotency_key=?', idempotencyKey);
        if (ex) return this.row(ex);
      }
      const jid = newId('job');
      const t = now();
      this.db.run(`INSERT INTO jobs(id,type,account_id,project_id,parent_id,status,priority,payload,max_attempts,run_after,idempotency_key,created_at,updated_at)
        VALUES(?,?,?,?,?,'queued',?,?,?,?,?,?,?)`, jid, type, accountId, projectId, parentId, priority, payload, maxAttempts, runAfter || 0, idempotencyKey, t, t);
      const job = this.get(jid);
      this.emit('changed', job);
      this.emit('available');
      return job;
    });
  }

  /** 原子领取一个可运行任务 */
  claim(types) {
    if (!types.length) return null;
    const t = now();
    return this.db.tx(() => {
      const ph = types.map(() => '?').join(',');
      const r = this.db.get(`SELECT id FROM jobs WHERE status='queued' AND run_after<=? AND type IN (${ph}) ORDER BY priority DESC, created_at ASC LIMIT 1`, t, ...types);
      if (!r) return null;
      const res = this.db.run(`UPDATE jobs SET status='running', lease_owner=?, lease_until=?, started_at=COALESCE(started_at,?), updated_at=? WHERE id=? AND status='queued'`,
        this.workerId, t + this.leaseMs, t, t, r.id);
      if (!res.changes) return null;
      const job = this.get(r.id);
      this.emit('changed', job);
      return job;
    });
  }

  heartbeat(jobId) {
    this.db.run(`UPDATE jobs SET lease_until=?, updated_at=? WHERE id=? AND status='running'`, now() + this.leaseMs, now(), jobId);
    return this.db.get('SELECT cancel_requested FROM jobs WHERE id=?', jobId)?.cancel_requested === 1;
  }

  /** 把租约过期的 running 任务放回队列（崩溃续跑）。返回恢复数量 */
  recoverExpired() {
    const t = now();
    const rows = this.db.all(`SELECT id FROM jobs WHERE status='running' AND lease_until < ?`, t);
    for (const r of rows) {
      this.db.run(`UPDATE jobs SET status='queued', lease_owner=NULL, lease_until=NULL, run_after=?, updated_at=? WHERE id=? AND status='running'`, t, t, r.id);
      this.event(r.id, 'warn', '检测到任务中断（进程重启或超时），已从检查点自动续跑');
    }
    if (rows.length) this.emit('available');
    return rows.length;
  }

  /** 服务启动时：本进程之前持有的 running 任务立即回收 */
  recoverOnStartup() {
    const t = now();
    const rows = this.db.all(`SELECT id FROM jobs WHERE status='running'`);
    for (const r of rows) {
      this.db.run(`UPDATE jobs SET status='queued', lease_owner=NULL, lease_until=NULL, run_after=?, updated_at=? WHERE id=?`, t, t, r.id);
      this.event(r.id, 'warn', '服务重启，任务从检查点自动续跑');
    }
    return rows.length;
  }

  complete(jobId, result) {
    const t = now();
    this.db.run(`UPDATE jobs SET status='succeeded', result=?, progress=1, lease_owner=NULL, lease_until=NULL, finished_at=?, updated_at=?, error=NULL, error_code=NULL WHERE id=?`, result ?? null, t, t, jobId);
    const job = this.get(jobId);
    this.emit('changed', job);
    this.wakeParent(job);
    return job;
  }

  fail(jobId, err) {
    const job = this.get(jobId);
    if (!job) return null;
    const attempts = job.attempts + 1;
    // PROVIDER_REJECT：上游明确拒收（400 参数不合法等），重试同样的请求必然同样失败，只能改输入，不能反复排队
    const nonRetryable = err?.nonRetryable || [ERR.INSUFFICIENT_CREDITS, ERR.BAD_INPUT, ERR.PROVIDER_CONFIG, ERR.PROVIDER_REJECT, ERR.CONTENT_BLOCKED].includes(err?.code);
    const t = now();
    const msg = String(err?.message || err).slice(0, 2000);
    if (!nonRetryable && attempts < job.max_attempts) {
      const delay = backoffMs(attempts, err?.retryDelayMs || 15000);
      this.db.run(`UPDATE jobs SET status='queued', attempts=?, run_after=?, error=?, error_code=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=?`,
        attempts, t + delay, msg, err?.code || null, t, jobId);
      this.event(jobId, 'warn', `执行出错，${Math.round(delay / 1000)} 秒后自动重试（第 ${attempts}/${job.max_attempts - 1} 次）：${msg}`);
    } else {
      this.db.run(`UPDATE jobs SET status='failed', attempts=?, error=?, error_code=?, lease_owner=NULL, lease_until=NULL, finished_at=?, updated_at=? WHERE id=?`,
        attempts, msg, err?.code || null, t, t, jobId);
      this.event(jobId, 'error', `任务失败：${msg}`, { code: err?.code });
    }
    const out = this.get(jobId);
    this.emit('changed', out);
    if (out.status === 'failed') this.wakeParent(out);
    return out;
  }

  /** 让出：回到队列，ms 后再跑（不计失败次数） */
  reschedule(jobId, ms, reason = '') {
    const t = now();
    this.db.run(`UPDATE jobs SET status='queued', run_after=?, lease_owner=NULL, lease_until=NULL, progress_text=COALESCE(?, progress_text), updated_at=? WHERE id=?`, t + ms, reason || null, t, jobId);
    this.emit('changed', this.get(jobId));
  }

  setWaiting(jobId, reason) {
    const t = now();
    this.db.run(`UPDATE jobs SET status='waiting', wait_reason=?, lease_owner=NULL, lease_until=NULL, updated_at=? WHERE id=?`, reason, t, jobId);
    const job = this.get(jobId);
    this.emit('changed', job);
    return job;
  }

  /** 人工操作后恢复。patch 合并进 payload */
  resume(jobId, patch = null) {
    const job = this.get(jobId);
    if (!job || job.status !== 'waiting') return job;
    const payload = patch ? { ...job.payload, ...patch } : job.payload;
    const t = now();
    this.db.run(`UPDATE jobs SET status='queued', wait_reason=NULL, payload=?, run_after=?, updated_at=? WHERE id=?`, payload, t, t, jobId);
    this.emit('available');
    const out = this.get(jobId);
    this.emit('changed', out);
    return out;
  }

  /** 修改排队中任务的 payload（如：用户在冷却时选择换号/先用已找到的）；runNow 立即可运行 */
  patchPayload(jobId, patch, { runNow = false } = {}) {
    const job = this.get(jobId);
    if (!job) return null;
    const t = now();
    this.db.run(`UPDATE jobs SET payload=?, run_after=CASE WHEN ? THEN ? ELSE run_after END, updated_at=? WHERE id=?`, { ...job.payload, ...patch }, runNow ? 1 : 0, t, t, jobId);
    if (runNow) this.emit('available');
    const out = this.get(jobId);
    this.emit('changed', out);
    return out;
  }

  /** 失败任务手动重试（后台/前端），从检查点继续 */
  retry(jobId) {
    const job = this.get(jobId);
    if (!job || !['failed', 'cancelled'].includes(job.status)) return job;
    const t = now();
    this.db.run(`UPDATE jobs SET status='queued', attempts=0, cancel_requested=0, run_after=?, finished_at=NULL, updated_at=? WHERE id=?`, t, t, jobId);
    this.event(jobId, 'info', '已手动重试，将从检查点继续');
    this.emit('available');
    const out = this.get(jobId);
    this.emit('changed', out);
    return out;
  }

  cancel(jobId, { cascade = true } = {}) {
    const job = this.get(jobId);
    if (!job || isTerminal(job.status)) return job;
    const t = now();
    if (job.status === 'running') {
      this.db.run(`UPDATE jobs SET cancel_requested=1, updated_at=? WHERE id=?`, t, jobId);
    } else {
      this.db.run(`UPDATE jobs SET status='cancelled', cancel_requested=1, finished_at=?, updated_at=? WHERE id=?`, t, t, jobId);
      this.event(jobId, 'warn', '任务已取消');
    }
    if (cascade) for (const c of this.children(jobId)) this.cancel(c.id);
    const out = this.get(jobId);
    this.emit('changed', out);
    return out;
  }

  markCancelled(jobId) {
    const t = now();
    this.db.run(`UPDATE jobs SET status='cancelled', lease_owner=NULL, lease_until=NULL, finished_at=?, updated_at=? WHERE id=?`, t, t, jobId);
    this.event(jobId, 'warn', '任务已取消');
    const out = this.get(jobId);
    this.emit('changed', out);
    this.wakeParent(out);
  }

  children(jobId) { return this.db.all('SELECT * FROM jobs WHERE parent_id=? ORDER BY created_at', jobId).map((r) => this.row(r)); }

  wakeParent(job) {
    if (!job?.parent_id) return;
    const t = now();
    const r = this.db.run(`UPDATE jobs SET run_after=? WHERE id=? AND status='queued' AND run_after>?`, t, job.parent_id, t);
    if (r.changes) this.emit('available');
  }

  progress(jobId, p, text) {
    const t = now();
    this.db.run(`UPDATE jobs SET progress=?, progress_text=COALESCE(?, progress_text), updated_at=? WHERE id=?`, Math.max(0, Math.min(1, p)), text ?? null, t, jobId);
    const job = this.get(jobId);
    this.emit('progress', job);
  }

  // —— 步骤检查点 ——
  getStep(jobId, key) {
    const r = this.db.get('SELECT * FROM job_steps WHERE job_id=? AND step_key=?', jobId, key);
    return r ? { ...r, output: j(r.output, null) } : null;
  }
  setStep(jobId, key, status, output) {
    this.db.run(`INSERT INTO job_steps(job_id,step_key,status,output,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(job_id,step_key) DO UPDATE SET status=excluded.status, output=excluded.output, updated_at=excluded.updated_at`, jobId, key, status, output === undefined ? null : JSON.stringify(output), now());
  }
  clearSteps(jobId, prefix = '') {
    if (prefix) this.db.run('DELETE FROM job_steps WHERE job_id=? AND step_key LIKE ?', jobId, prefix + '%');
    else this.db.run('DELETE FROM job_steps WHERE job_id=?', jobId);
  }

  // —— 事件 ——
  event(jobId, level, message, data = null) {
    const job = this.db.get('SELECT project_id, account_id, type FROM jobs WHERE id=?', jobId);
    const t = now();
    const r = this.db.run('INSERT INTO job_events(job_id,project_id,account_id,level,message,data,created_at) VALUES(?,?,?,?,?,?,?)',
      jobId, job?.project_id || null, job?.account_id || null, level, String(message).slice(0, 4000), data, t);
    const ev = { id: Number(r.lastInsertRowid), jobId, jobType: job?.type, projectId: job?.project_id, accountId: job?.account_id, level, message, data, createdAt: t };
    this.emit('event', ev);
    return ev;
  }
  events(jobId, { afterId = 0, limit = 500 } = {}) {
    return this.db.all('SELECT * FROM job_events WHERE job_id=? AND id>? ORDER BY id LIMIT ?', jobId, afterId, limit).map((e) => ({ ...e, data: j(e.data) }));
  }
}

/**
 * Worker：按任务类型并发执行 handler。
 * handlers: { [type]: { run: async (ctx) => result, concurrency?: number, timeoutMs?: number } }
 */
export class Worker {
  constructor(queue, handlers, { pollMs = 1000, heartbeatMs = 15000, log = console } = {}) {
    Object.assign(this, { queue, handlers, pollMs, heartbeatMs, log });
    this.running = new Map(); // jobId -> type
    this.active = false;
    this.timer = null;
    this.onAvailable = () => this.tick();
  }

  start() {
    if (this.active) return;
    this.active = true;
    this.queue.recoverOnStartup();
    this.queue.on('available', this.onAvailable);
    this.timer = setInterval(() => { try { this.queue.recoverExpired(); } catch (e) { this.log.error?.(e); } this.tick(); }, this.pollMs);
    this.tick();
  }

  async stop({ waitMs = 5000 } = {}) {
    this.active = false;
    clearInterval(this.timer);
    this.queue.off('available', this.onAvailable);
    const t0 = Date.now();
    while (this.running.size && Date.now() - t0 < waitMs) await new Promise((r) => setTimeout(r, 50));
  }

  countByType(type) { let n = 0; for (const t of this.running.values()) if (t === type) n++; return n; }

  tick() {
    if (!this.active || this.ticking) return;
    this.ticking = true;
    try {
      for (;;) {
        const free = Object.entries(this.handlers).filter(([t, h]) => this.countByType(t) < (h.concurrency || 1)).map(([t]) => t);
        if (!free.length) break;
        const job = this.queue.claim(free);
        if (!job) break;
        this.running.set(job.id, job.type);
        this.execute(job).finally(() => { this.running.delete(job.id); setImmediate(() => this.tick()); });
      }
    } finally { this.ticking = false; }
  }

  async execute(job) {
    const q = this.queue;
    const h = this.handlers[job.type];
    let cancelFlag = job.cancel_requested;
    const hb = setInterval(() => { try { if (q.heartbeat(job.id)) cancelFlag = true; } catch (_) {} }, this.heartbeatMs);
    const ctx = makeContext(q, job, () => cancelFlag);
    try {
      if (cancelFlag) throw new CancelledError();
      const result = await h.run(ctx);
      if (cancelFlag) throw new CancelledError();
      q.complete(job.id, result ?? null);
    } catch (e) {
      if (e instanceof YieldSignal) q.reschedule(job.id, e.ms, e.reason);
      else if (e instanceof WaitSignal) q.setWaiting(job.id, e.reason);
      else if (e instanceof CancelledError || e?.code === ERR.CANCELLED) q.markCancelled(job.id);
      else {
        this.log.error?.(`[job ${job.type} ${job.id}]`, e?.stack || e);
        q.fail(job.id, e);
      }
    } finally {
      clearInterval(hb);
    }
  }
}

export function makeContext(q, job, isCancelled = () => false) {
  const ctx = {
    job,
    payload: job.payload,
    queue: q,
    log: (message, data) => q.event(job.id, 'info', message, data),
    warn: (message, data) => q.event(job.id, 'warn', message, data),
    progress: (p, text) => { q.progress(job.id, p, text); if (text) q.event(job.id, 'progress', text, { p }); },
    checkCancel: () => { if (isCancelled() || q.get(job.id)?.cancel_requested) throw new CancelledError(); },
    /** 步骤检查点：完成过的步骤直接返回结果 */
    async step(key, fn) {
      const s = q.getStep(job.id, key);
      if (s && s.status === 'done') return s.output;
      ctx.checkCancel();
      const out = await fn();
      q.setStep(job.id, key, 'done', out === undefined ? null : out);
      return out;
    },
    getStep: (key) => q.getStep(job.id, key)?.output ?? null,
    setStep: (key, output) => q.setStep(job.id, key, 'done', output),
    resetSteps: (prefix) => q.clearSteps(job.id, prefix),
    yield: (ms, reason) => { throw new YieldSignal(ms, reason); },
    waitFor: (reason) => { throw new WaitSignal(reason); },
    enqueueChild: (spec) => q.enqueue({ accountId: job.account_id, projectId: job.project_id, ...spec, parentId: job.id }),
    /** 等待全部子任务结束；未结束则让出 */
    waitChildren(pollMs = 3000) {
      const kids = q.children(job.id);
      const pending = kids.filter((k) => !isTerminal(k.status));
      if (pending.length) {
        const human = pending.filter((k) => k.status === 'waiting').length;
        throw new YieldSignal(human === pending.length ? Math.max(pollMs, 10000) : pollMs, human ? `等待 ${pending.length} 个子任务（其中 ${human} 个待人工处理）` : `等待 ${pending.length} 个子任务`);
      }
      return kids;
    },
  };
  return ctx;
}
