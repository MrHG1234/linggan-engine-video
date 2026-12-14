// 详情数据缓存（按平台+条目 id）：拆解/生成阶段复用，不重复打开详情页（灵感引擎的做法）。
export class DetailCache {
  constructor({ store, ttlMs = 7 * 86400e3, now = () => Date.now() } = {}) { Object.assign(this, { store, ttlMs, now }); this.mem = new Map(); }
  k(platform, id) { return `detail:${platform}:${id}`; }
  get(platform, id) {
    const v = this.mem.get(this.k(platform, id)) || this.store?.get?.(this.k(platform, id));
    if (!v || this.now() - v.at > this.ttlMs) return null;
    return v.item;
  }
  set(platform, id, item) { const v = { at: this.now(), item }; this.mem.set(this.k(platform, id), v); this.store?.set?.(this.k(platform, id), v); }
  merge(platform, id, patch) { const cur = this.get(platform, id) || {}; this.set(platform, id, { ...cur, ...patch }); return this.get(platform, id); }
}
