// 客户端命令通道：服务端把命令写入 agent_commands，客户端长轮询领取、执行、回报。
// 流水线里 await bridge.call(accountId, type, payload) 即可像调用本地函数一样调用客户端能力。
import { EventEmitter } from 'node:events';
import { id as newId, now, j } from '../db/index.js';
import { AppError, ERR } from '@lj/shared';

const ONLINE_MS = 45000;

export function makeBridge(db) {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  const api = {
    bus,
    register(accountId, { deviceId, name, os, version }) {
      const ex = db.get('SELECT * FROM agents WHERE account_id=? AND device_id=?', accountId, deviceId);
      const t = now();
      if (ex) {
        db.run('UPDATE agents SET name=?, os=?, version=?, last_seen=?, status=? WHERE id=?', name || ex.name, os || ex.os, version || ex.version, t, 'online', ex.id);
        return db.get('SELECT * FROM agents WHERE id=?', ex.id);
      }
      const aid = newId('agt');
      db.run('INSERT INTO agents(id,account_id,device_id,name,os,version,status,platforms,last_seen,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', aid, accountId, deviceId, name || '我的电脑', os || '', version || '', 'online', '{}', t, t);
      return db.get('SELECT * FROM agents WHERE id=?', aid);
    },
    /** accountId 给了就只认本账号的电脑（路由层一律传，防止替别人的电脑报在线） */
    heartbeat(agentId, { platforms, busy }, accountId = null) {
      if (accountId && !db.get('SELECT id FROM agents WHERE id=? AND account_id=?', agentId, accountId)) return;
      db.run('UPDATE agents SET last_seen=?, status=?, platforms=? WHERE id=?', now(), busy ? 'busy' : 'online', platforms || {}, agentId);
      const a = db.get('SELECT account_id FROM agents WHERE id=?', agentId);
      if (a) bus.emit(`status:${a.account_id}`, api.status(a.account_id));
    },
    /** 账号下在线的客户端（最近心跳） */
    online(accountId) {
      return db.all('SELECT * FROM agents WHERE account_id=? AND last_seen>? ORDER BY last_seen DESC', accountId, now() - ONLINE_MS).map((a) => ({ ...a, platforms: j(a.platforms, {}) }));
    },
    status(accountId) {
      const agents = api.online(accountId);
      const a = agents[0];
      return { online: !!a, agent: a ? { id: a.id, name: a.name, os: a.os, version: a.version, lastSeen: a.last_seen } : null, platforms: a?.platforms || {} };
    },
    /** 下发命令（幂等键相同则复用） */
    send(accountId, type, payload, { idempotencyKey = null, jobId = null, timeoutMs = 120000 } = {}) {
      if (idempotencyKey) {
        const ex = db.get('SELECT * FROM agent_commands WHERE idempotency_key=?', idempotencyKey);
        if (ex) {
          // 失败/超时的命令允许重新下发
          if (['failed', 'expired'].includes(ex.status)) {
            db.run("UPDATE agent_commands SET status='pending', error=NULL, result=NULL, delivered_at=NULL, finished_at=NULL, deadline=? WHERE id=?", now() + timeoutMs, ex.id);
            bus.emit(`cmd:${accountId}`);
          }
          return ex.id;
        }
      }
      const cid = newId('cmd');
      db.run('INSERT INTO agent_commands(id,account_id,type,payload,status,idempotency_key,job_id,created_at,deadline) VALUES(?,?,?,?,?,?,?,?,?)', cid, accountId, type, payload || {}, 'pending', idempotencyKey, jobId, now(), now() + timeoutMs);
      bus.emit(`cmd:${accountId}`);
      return cid;
    },
    /** 客户端领取（长轮询由路由层实现） */
    take(accountId, agentId, limit = 3) {
      return db.tx(() => {
        // 已投递但超过 deadline 的命令视为丢失，重新变为 pending（客户端可能崩溃了）
        db.run("UPDATE agent_commands SET status='pending', agent_id=NULL WHERE account_id=? AND status='delivered' AND deadline<?", accountId, now());
        const rows = db.all("SELECT * FROM agent_commands WHERE account_id=? AND status='pending' ORDER BY created_at LIMIT ?", accountId, limit);
        for (const r of rows) db.run("UPDATE agent_commands SET status='delivered', agent_id=?, delivered_at=? WHERE id=?", agentId, now(), r.id);
        return rows.map((r) => ({ id: r.id, type: r.type, payload: j(r.payload, {}), deadline: r.deadline }));
      });
    },
    progress(cmdId, progress, accountId = null) {
      if (accountId && !db.get('SELECT id FROM agent_commands WHERE id=? AND account_id=?', cmdId, accountId)) return;
      db.run('UPDATE agent_commands SET progress=?, deadline=MAX(deadline, ?) WHERE id=?', progress, now() + 120000, cmdId);
      bus.emit(`progress:${cmdId}`, progress);
    },
    finish(cmdId, { ok, data, error }, accountId = null) {
      const c = db.get('SELECT * FROM agent_commands WHERE id=?', cmdId);
      if (!c || ['done', 'failed'].includes(c.status)) return;
      if (accountId && c.account_id !== accountId) return; // 只能回报本账号的命令
      db.run('UPDATE agent_commands SET status=?, result=?, error=?, finished_at=? WHERE id=?', ok ? 'done' : 'failed', ok ? (data ?? null) : null, ok ? null : error || { message: '未知错误' }, now(), cmdId);
      bus.emit(`done:${cmdId}`);
    },
    get(cmdId) { const r = db.get('SELECT * FROM agent_commands WHERE id=?', cmdId); return r && { ...r, payload: j(r.payload), result: j(r.result), error: j(r.error), progress: j(r.progress) }; },
    /**
     * 下发并等待结果。客户端离线时等待 offlineGraceMs 后抛 AGENT_OFFLINE（可重试）。
     */
    async call(accountId, type, payload, { idempotencyKey = null, jobId = null, timeoutMs = 120000, offlineGraceMs = 20000, onProgress = null } = {}) {
      if (!api.online(accountId).length) {
        const t0 = Date.now();
        while (!api.online(accountId).length) {
          if (Date.now() - t0 > offlineGraceMs) throw new AppError(ERR.AGENT_OFFLINE, '客户端未连接', { retryable: true });
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      const cid = api.send(accountId, type, payload, { idempotencyKey, jobId, timeoutMs });
      const progressHandler = onProgress ? (p) => onProgress(j(p, p)) : null;
      if (progressHandler) bus.on(`progress:${cid}`, progressHandler);
      try {
        const deadlineAt = Date.now() + timeoutMs + 5000;
        for (;;) {
          const c = api.get(cid);
          if (c.status === 'done') return c.result;
          if (c.status === 'failed') {
            const e = c.error || {};
            throw new AppError(e.code || ERR.PROVIDER_ERROR, e.message || '客户端执行失败', { retryable: ['RISK_CONTROL', 'TIMEOUT', 'AGENT_OFFLINE'].includes(e.code), details: e.details });
          }
          if (Date.now() > deadlineAt && c.status !== 'delivered') {
            db.run("UPDATE agent_commands SET status='expired' WHERE id=? AND status IN ('pending')", cid);
            throw new AppError(ERR.TIMEOUT, `客户端执行超时（${type}）`, { retryable: true });
          }
          // 已投递：客户端在执行，进度会延长 deadline
          if (c.status === 'delivered' && c.deadline < Date.now() - 5000) {
            throw new AppError(ERR.TIMEOUT, `客户端执行超时（${type}）`, { retryable: true });
          }
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 1000);
            bus.once(`done:${cid}`, () => { clearTimeout(t); resolve(); });
          });
        }
      } finally {
        if (progressHandler) bus.off(`progress:${cid}`, progressHandler);
      }
    },
  };
  return api;
}
