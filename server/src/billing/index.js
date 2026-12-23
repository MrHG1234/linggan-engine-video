// 积分与计费（老板决策 2026-11-29 + 补充说明 2 §2 + 2026-12-09 拍板）：
//   - 1 元 = 100 积分；按「真实成本 × 倍率」扣积分（默认 ×2）。积分一律取整：每一笔向上取整（DECISIONS D47）。
//   - 真实发生上游成本才扣：成本为 0 的调用不扣；系统自动重做也一样，只有上游真的收了钱才扣。
//   - 失败退还：上游退了多少成本，就把客户为这一笔扣的积分按比例全额退（含利润）；上游不退的不退。
//   - 不报价、不冻结；每一笔计费调用前只检查「余额够不够这一笔」，不够就停在断点，充值后自动继续。
//   - 单条上限默认关闭（BILLING_MAX_CREDITS_PER_VIDEO=0）；客户只看到积分，成本只进 cost_ledger。
import { id as newId, now } from '../db/index.js';
import { AppError, ERR } from '@lj/shared';

/** 成本类别 → 客户看得懂的扣费说明 */
export const CUSTOMER_KIND = { text: 'AI 分析与写文案', vision: 'AI 看画面', video: '视频生成', tts: '配音', asr: '识别原视频口播', image: '形象预览', lipsync: '对口型', voice_clone: '声音定制' };

const r2 = (x) => Math.round(x * 100) / 100;

export function makeBilling(db, cfg, { onLowBalance = () => {} } = {}) {
  const B = cfg.billing || { creditPerYuan: cfg.creditPerYuan || 100, markup: 2, maxCreditsPerVideo: 0 };
  // 低余额提醒线：1 元 = 100 积分 → 10 元（原来的 100 是 1 元 = 10 时的口径）
  const lowLine = (B.creditPerYuan || 100) * 10;
  // 每笔向上取整；1e-9 防止浮点把 20.000000001 取成 21
  const toCredits = (yuan) => { const v = Math.max(0, Number(yuan) || 0) * B.creditPerYuan * B.markup; return v > 0 ? Math.ceil(v - 1e-9) : 0; };
  // 在途预留（2026-12-22）：并发调用同时通过预检、之后才一起 record 时，只看已扣积分会把余额/单条上限打穿。
  // 预检时把「已通过但还没 record」的估算积分记在这里，下一次预检把它当已占用；调用结束 release（幂等）。
  const pendingAcc = new Map(); // accountId → 在途估算积分
  const pendingProj = new Map(); // projectId → 在途估算积分
  const pendingOf = (map, key) => (key && map.get(key)) || 0;
  const addPending = (map, key, delta) => {
    if (!key || !delta) return;
    const v = r2((map.get(key) || 0) + delta);
    if (v > 1e-9) map.set(key, v); else map.delete(key);
  };
  const ledger = (accountId, delta, { reason, ref = null, projectId = null, kind }) => {
    const bal = api.balance(accountId);
    db.run('INSERT INTO credit_ledger(id,account_id,delta,balance,reason,ref,created_at,project_id,kind) VALUES(?,?,?,?,?,?,?,?,?)', newId('cl'), accountId, delta, bal, reason, ref, now(), projectId, kind);
    return bal;
  };
  // 预检核心（2026-12-22）：余额扣除同账号在途预留后仍需 ≥ need；单条上限按「已扣 + 本项目在途 + 本次」算。
  const checkSpend = (accountId, need, what, projectId) => {
    const bal = api.balance(accountId);
    const pendA = pendingOf(pendingAcc, accountId);
    if (bal - pendA < need || bal <= 0) throw new AppError(ERR.INSUFFICIENT_CREDITS, '余额不足，充值后继续', { details: { need, balance: bal, pending: r2(pendA), what } });
    if (projectId && need > 0 && B.maxCreditsPerVideo > 0) {
      const used = api.projectCredits(projectId);
      const pendP = pendingOf(pendingProj, projectId);
      const committed = r2(used + pendP);
      if (committed + need > B.maxCreditsPerVideo) throw new AppError(ERR.CREDIT_CAP, `这条视频已用 ${Math.ceil(committed)} 积分，${what}还需约 ${Math.ceil(need)} 积分，会超过单条上限 ${B.maxCreditsPerVideo} 积分，已暂停。可以减少重做次数，或联系我们调整上限。`, { details: { used, pending: pendP, need, cap: B.maxCreditsPerVideo } });
    }
  };
  const api = {
    onGrant: null, // 充值/加积分后回调（用于「余额不足」断点自动续做）
    rules: { creditPerYuan: B.creditPerYuan, markup: B.markup, maxCreditsPerVideo: B.maxCreditsPerVideo },
    toCredits,
    balance: (accountId) => db.get('SELECT credits FROM accounts WHERE id=?', accountId)?.credits ?? 0,
    grant(accountId, credits, reason = '充值', ref = null) {
      return db.tx(() => {
        db.run('UPDATE accounts SET credits=credits+? WHERE id=?', credits, accountId);
        const bal = ledger(accountId, credits, { reason, ref, kind: 'grant' });
        if (credits > 0) setImmediate(() => api.onGrant?.(accountId, bal));
        return bal;
      });
    },
    /** 本项目（= 一条视频）已实际扣除的积分（扣掉已退还的） */
    projectCredits(projectId) {
      if (!projectId) return 0;
      return r2(db.get('SELECT COALESCE(SUM(credits - refunded_credits),0) c FROM cost_ledger WHERE project_id=?', projectId).c);
    },
    capLeft(projectId) { return B.maxCreditsPerVideo > 0 ? r2(B.maxCreditsPerVideo - api.projectCredits(projectId)) : Infinity; },
    /**
     * 预检：余额够不够、会不会超过单条上限。estimateYuan 是成本（元），内部按规则换算积分。
     * 文案只出现积分，不出现成本。
     * 2026-12-22：计入在途预留（pending），但自身不占预留（一次性预检的调用方不 release，不能泄漏）。
     */
    beforeSpend(accountId, estimateYuan, what = '', { projectId = null } = {}) {
      if (!accountId) return 0;
      const need = toCredits(estimateYuan);
      checkSpend(accountId, need, what, projectId);
      return need;
    },
    /**
     * 预检并占用「在途预留」（2026-12-22）：并发调用各自 reserve，只有余额/单条上限扣掉其他在途预留后仍够的才通过。
     * 返回句柄 { need, accountId, projectId, release() }；调用方在调用结束（成功 record 消耗或失败）后 release，
     * release 幂等；record 时带上 reservation 也会自动消耗它。
     */
    reserve(accountId, estimateYuan, what = '', { projectId = null } = {}) {
      if (!accountId) return { need: 0, accountId: null, projectId, release() {} };
      const need = toCredits(estimateYuan);
      checkSpend(accountId, need, what, projectId);
      addPending(pendingAcc, accountId, need);
      addPending(pendingProj, projectId, need);
      let released = false;
      return {
        need, accountId, projectId,
        release() {
          if (released) return;
          released = true;
          addPending(pendingAcc, accountId, -need);
          addPending(pendingProj, projectId, -need);
        },
      };
    },
    /** 当前在途预留（诊断/测试用）：{ account, project } */
    pending(accountId, projectId = null) {
      return { account: r2(pendingOf(pendingAcc, accountId)), project: r2(pendingOf(pendingProj, projectId)) };
    },
    /**
     * 记录一次真实成本并按规则扣积分（允许扣成负数，避免已经花出去的钱记不上；之后的预检会阻断）
     * @param {{accountId,projectId,jobId,provider,model,kind,usage,costYuan,note,label}} e
     * @returns {{ costId: string, credits: number }}
     */
    record(e) {
      if (e.reservation) e.reservation.release?.(); // 2026-12-22：消耗在途预留（幂等，S.llm 的 finally 再调也无妨）
      const costYuan = Math.max(0, Number(e.costYuan) || 0);
      // free：平台自己承担的调用（2026-12-23 确认页识别视频类型），成本照记、不扣客户积分
      const credits = e.free ? 0 : toCredits(costYuan);
      const label = e.label || CUSTOMER_KIND[e.kind] || 'AI 处理';
      return db.tx(() => {
        const cid = newId('cost');
        db.run(`INSERT INTO cost_ledger(id,account_id,project_id,job_id,provider,model,kind,usage,cost_yuan,credits,note,created_at,label) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          cid, e.accountId || null, e.projectId || null, e.jobId || null, e.provider || '', e.model || '', e.kind || '', e.usage || null, costYuan, credits, e.note || '', now(), label);
        if (e.accountId && credits > 0) {
          db.run('UPDATE accounts SET credits=credits-? WHERE id=?', credits, e.accountId);
          const bal = ledger(e.accountId, -credits, { reason: label, ref: cid, projectId: e.projectId, kind: 'charge' });
          if (bal < lowLine) onLowBalance(e.accountId, bal);
        }
        return { costId: cid, credits };
      });
    },
    /**
     * 失败退还：上游退了 refundYuan（元）成本 → 按当初为这笔实际扣的积分等比例退（含利润），幂等、不会超退。
     * @returns 本次退还的积分
     */
    refund({ costId, refundYuan = null, ratio = null, reason = '生成失败，积分已退回' }) {
      return db.tx(() => {
        const row = db.get('SELECT * FROM cost_ledger WHERE id=?', costId);
        if (!row) return 0;
        const k = ratio !== null ? ratio : row.cost_yuan > 0 ? (Number(refundYuan) || 0) / row.cost_yuan : 0;
        const want = Math.min(row.credits, Math.ceil(row.credits * Math.max(0, Math.min(1, k)) - 1e-9));
        const back = Math.max(0, want - row.refunded_credits);
        if (back <= 0) return 0;
        const backYuan = r2(Math.min(row.cost_yuan, row.cost_yuan * Math.max(0, Math.min(1, k))));
        db.run('UPDATE cost_ledger SET refunded_yuan=?, refunded_credits=refunded_credits+? WHERE id=?', backYuan, back, costId);
        if (row.account_id) {
          db.run('UPDATE accounts SET credits=credits+? WHERE id=?', back, row.account_id);
          ledger(row.account_id, back, { reason: `${row.label || '生成'}：${reason}`, ref: costId, projectId: row.project_id, kind: 'refund' });
        }
        return back;
      });
    },
    /** 后台核算：成本（元）明细 */
    projectCost(projectId) {
      const rows = db.all('SELECT kind, provider, SUM(cost_yuan - refunded_yuan) yuan, SUM(credits - refunded_credits) credits, COUNT(*) n FROM cost_ledger WHERE project_id=? GROUP BY kind, provider', projectId);
      const total = rows.reduce((s, r) => s + r.yuan, 0);
      return { totalYuan: r2(total), totalCredits: r2(rows.reduce((s, r) => s + r.credits, 0)), breakdown: rows };
    },
    /** 客户视角：只有积分 */
    projectCredit(projectId) {
      const by = db.all('SELECT COALESCE(label, kind) label, SUM(credits) charged, SUM(refunded_credits) refunded FROM cost_ledger WHERE project_id=? GROUP BY COALESCE(label, kind) ORDER BY charged DESC', projectId);
      const charged = r2(by.reduce((s, r) => s + r.charged, 0)), refunded = r2(by.reduce((s, r) => s + r.refunded, 0));
      return { used: r2(charged - refunded), charged, refunded, items: by.filter((r) => r.charged > 0).map((r) => ({ label: r.label, credits: r2(r.charged - r.refunded), refunded: r2(r.refunded) })) };
    },
    jobCost(jobId) { return db.get('SELECT SUM(cost_yuan - refunded_yuan) yuan FROM cost_ledger WHERE job_id=?', jobId)?.yuan || 0; },
    onRecharge: null, // 预留：接入支付后回调 grant()
  };
  return api;
}

/**
 * 一次性迁移（2026-12-09 拍板 W-6）：口径从「1 元 = 10 积分」改成「1 元 = 100 积分」时，
 * 已有账号的余额 ×10，并在积分明细里记一笔「积分单位调整（1 元 = 100 积分）」。
 * 只在新口径（creditPerYuan = 100）下执行；用 meta 记一次，重复启动不会重复加。
 * @returns {{ scaled: number, accounts: number }}
 */
export function migrateCreditScale(db, cfg) {
  if (Number(cfg.billing?.creditPerYuan || cfg.creditPerYuan || 0) !== 100) return { scaled: 0, accounts: 0 };
  if (db.get("SELECT v FROM meta WHERE k='credit_scale'")?.v === '100') return { scaled: 0, accounts: 0 };
  const rows = db.all('SELECT id, credits FROM accounts WHERE credits > 0');
  let accounts = 0;
  db.tx(() => {
    for (const a of rows) {
      const add = Math.floor(Number(a.credits) * 9);
      if (add <= 0) continue;
      db.run('UPDATE accounts SET credits=credits+? WHERE id=?', add, a.id);
      const bal = a.credits + add;
      db.run('INSERT INTO credit_ledger(id,account_id,delta,balance,reason,ref,created_at,project_id,kind) VALUES(?,?,?,?,?,?,?,?,?)',
        newId('cl'), a.id, add, bal, '积分单位调整（1 元 = 100 积分）', null, now(), null, 'grant');
      accounts++;
    }
    db.run("INSERT OR REPLACE INTO meta(k,v) VALUES('credit_scale','100')");
  });
  return { scaled: 1, accounts };
}
