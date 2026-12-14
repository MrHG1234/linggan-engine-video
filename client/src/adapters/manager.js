// 平台账号管理（多账号：每个抖音号独立 profile、独立节流计数与风控状态）+ 适配器实例缓存。
import { mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Throttle, fileStore } from './common/throttle.js';
import { RiskGuard } from './common/risk-guard.js';
import { DetailCache } from './common/detail-cache.js';
import { DouyinAdapter } from './douyin/index.js';
import { KuaishouAdapter, ChannelsAdapter, BilibiliAdapter, XiaohongshuVideoAdapter } from './common/stubs.js';
import { PLATFORMS, AppError, ERR } from '@lj/shared';

const CLASSES = { douyin: DouyinAdapter, kuaishou: KuaishouAdapter, channels: ChannelsAdapter, bilibili: BilibiliAdapter, xiaohongshu: XiaohongshuVideoAdapter };

export class PlatformManager {
  constructor({ dataDir, chromium = null, interact = null, log = () => {}, throttleLimits = {}, throttleSleep, headless = false, bundledChromium = null, humanOpts = null, netTimeoutMs = 15000, onRiskChange = () => {}, background = false }) {
    Object.assign(this, { dataDir, chromium, interact, log, headless, bundledChromium, humanOpts, netTimeoutMs, onRiskChange, background });
    mkdirSync(dataDir, { recursive: true });
    this.file = join(dataDir, 'accounts.json');
    this.store = fileStore(join(dataDir, 'guard-state.json'), fs);
    this.throttle = new Throttle({ limits: throttleLimits, store: this.store, ...(throttleSleep ? { sleep: throttleSleep } : {}) });
    this.cache = new DetailCache({ store: this.store });
    this.adapters = new Map();
    this.accounts = existsSync(this.file) ? JSON.parse(readFileSync(this.file, 'utf8')) : {};
  }
  save() { writeFileSync(this.file, JSON.stringify(this.accounts, null, 1)); }
  list(platform = 'douyin') { return this.accounts[platform] || []; }
  account(platform = 'douyin', id = null) {
    const list = this.list(platform);
    const a = id ? list.find((x) => x.id === id) : list.find((x) => x.isDefault) || list[0];
    if (!a) {
      if (id) throw new AppError(ERR.BAD_INPUT, '这个抖音号已经不在客户端里了');
      return this.addAccount(platform);
    }
    return a;
  }
  addAccount(platform = 'douyin', nickname = '') {
    if (!PLATFORMS[platform]) throw new AppError(ERR.BAD_INPUT, '不支持的平台');
    const id = `${platform}_${randomUUID().slice(0, 8)}`;
    const list = this.list(platform);
    const a = { id, platform, nickname: nickname || `${PLATFORMS[platform].name}号 ${list.length + 1}`, profileDir: join(this.dataDir, 'profiles', platform, id), isDefault: list.length === 0, createdAt: Date.now() };
    mkdirSync(a.profileDir, { recursive: true });
    this.accounts[platform] = [...list, a];
    this.save();
    return a;
  }
  removeAccount(platform, id) {
    const ad = this.adapters.get(`${platform}:${id}`);
    if (ad) { ad.close(); this.adapters.delete(`${platform}:${id}`); }
    const list = this.list(platform).filter((x) => x.id !== id);
    if (list.length && !list.some((x) => x.isDefault)) list[0].isDefault = true;
    this.accounts[platform] = list;
    this.save();
    try { rmSync(join(this.dataDir, 'profiles', platform, id), { recursive: true, force: true }); } catch (_) {}
  }
  setDefault(platform, id) { for (const a of this.list(platform)) a.isDefault = a.id === id; this.save(); }
  rename(platform, id, nickname) { const a = this.list(platform).find((x) => x.id === id); if (a) { a.nickname = nickname; this.save(); } }

  adapter(platform = 'douyin', accountId = null) {
    const Cls = CLASSES[platform];
    if (!Cls) throw new AppError(ERR.BAD_INPUT, '不支持的平台');
    const acc = this.account(platform, accountId);
    const key = `${platform}:${acc.id}`;
    let ad = this.adapters.get(key);
    if (!ad) {
      const risk = new RiskGuard({ store: this.store, key, log: (m) => this.log(`[${acc.nickname}] ${m}`), onChange: (s) => this.onRiskChange(platform, acc.id, s) });
      ad = new Cls({ account: acc, throttle: this.throttle, risk, cache: this.cache, interact: this.interact, log: (m) => this.log(`[${acc.nickname}] ${m}`), chromium: this.chromium, headless: this.headless, bundledChromium: this.bundledChromium, background: this.background });
      ad.netTimeoutMs = this.netTimeoutMs;
      if (this.humanOpts) ad.humanOpts = this.humanOpts;
      this.adapters.set(key, ad);
    }
    return ad;
  }
  async status() {
    const out = {};
    for (const p of Object.keys(PLATFORMS)) {
      const accs = [];
      for (const a of this.list(p)) {
        const ad = this.adapters.get(`${p}:${a.id}`);
        const risk = ad ? ad.risk.status() : new RiskGuard({ store: this.store, key: `${p}:${a.id}` }).status();
        let loggedIn = a.loggedIn ?? null;
        if (ad?.context) { try { loggedIn = (await ad.status()).loggedIn; a.loggedIn = loggedIn; } catch (_) {} }
        accs.push({ id: a.id, nickname: a.nickname, isDefault: !!a.isDefault, loggedIn, sessionOpen: !!ad?.page, risk, state: risk.state !== 'normal' ? risk.state : loggedIn === false ? 'need_login' : 'ok' });
      }
      out[p] = { supported: PLATFORMS[p].status === 'ready', accounts: accs };
    }
    return out;
  }
  async closeAll() { for (const a of this.adapters.values()) await a.close(); }
}
