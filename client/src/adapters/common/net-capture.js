// 被动监听页面自身发出的接口响应（不主动请求平台接口，不并发）。
export function createNetCapture(page, patterns) {
  const buckets = new Map(Object.keys(patterns).map((k) => [k, []]));
  const waiters = [];
  const handler = async (resp) => {
    const url = resp.url();
    for (const [name, re] of Object.entries(patterns)) {
      if (!re.test(url)) continue;
      let body = null;
      try { body = await resp.json(); } catch (_) { return; }
      const rec = { name, url, status: resp.status(), body, at: Date.now() };
      buckets.get(name).push(rec);
      for (const w of [...waiters]) if (w.name === name && w.since <= rec.at) { waiters.splice(waiters.indexOf(w), 1); w.resolve(rec); }
    }
  };
  page.on('response', handler);
  return {
    /** 取出并清空某类响应 */
    drain(name) { const a = buckets.get(name) || []; buckets.set(name, []); return a; },
    peek(name) { return buckets.get(name) || []; },
    /** 等待下一条响应（since 之后），超时返回 null */
    waitFor(name, { timeoutMs = 15000, since = Date.now() } = {}) {
      const hit = (buckets.get(name) || []).find((r) => r.at >= since);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => {
        const w = { name, since, resolve };
        waiters.push(w);
        setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) { waiters.splice(i, 1); resolve(null); } }, timeoutMs);
      });
    },
    dispose() { page.off('response', handler); },
  };
}
