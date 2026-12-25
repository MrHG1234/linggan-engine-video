/**
 * 限并发跑一批、按输入顺序返回（2026-12-21 提速；2026-12-25 从 analyze.js 挪出来，配音 / 复用原片共用）。
 * 任一项抛错就把「还没开始的」全部停掉（fail-fast）：余额不足 / 超上限时不该再接着花后面几十项的钱。
 * 已经在跑的那几个没法中途取消，但会等它们结束，最后统一抛出第一个错（保持调用方看到的原因不变）。
 */
export async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  let err = null;
  const worker = async () => {
    while (i < list.length && !err) {
      const k = i++;
      try { out[k] = await fn(list[k], k); } catch (e) { if (!err) err = e; return; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, list.length)) }, worker));
  if (err) throw err;
  return out;
}

/** 几件互不依赖的事同时做：等全部结束再抛第一个错（不留还在花钱的尾巴给重试撞上） */
export async function allDone(...jobs) {
  const r = await Promise.allSettled(jobs);
  const bad = r.find((x) => x.status === 'rejected');
  if (bad) throw bad.reason;
  return r.map((x) => x.value);
}
