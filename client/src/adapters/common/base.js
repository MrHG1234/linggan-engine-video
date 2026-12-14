// 适配器公共基类：会话常驻、节流、风控、拟人、验证交互、静默重试。所有平台（含空实现）都继承它。
import { AppError, ERR, sleep } from '@lj/shared';
import { classifySignal } from './risk-guard.js';
import { launchOptions, OFFSCREEN } from './stealth.js';
import { STEALTH_INIT_SCRIPT } from './stealth.js';
import { humanize } from './human.js';

export const SESSION_IDLE_MS = 6 * 3600e3; // 空闲 6 小时才释放（DECISIONS D26）

export class BaseAdapter {
  /**
   * @param {object} o
   * @param {string} o.platform
   * @param {{id:string, profileDir:string, nickname?:string}} o.account 平台账号（多账号：每个号独立 profile）
   * @param {import('./throttle.js').Throttle} o.throttle
   * @param {import('./risk-guard.js').RiskGuard} o.risk
   * @param {import('./detail-cache.js').DetailCache} o.cache
   * @param {(req:{kind:'captcha'|'login', page:any, clip?:any, isResolved:()=>Promise<boolean>})=>Promise<boolean>} [o.interact] 验证映射（由 agent 提供）
   */
  constructor({ platform, account, throttle, risk, cache, interact = null, log = () => {}, chromium = null, headless = false, bundledChromium = null, background = false }) {
    Object.assign(this, { platform, account, throttle, risk, cache, interact, log, chromium, headless, bundledChromium, background });
    this.context = null; this.page = null; this.human = null; this.idleTimer = null;
    this.emptyStreak = 0;
  }

  get acct() { return `${this.platform}:${this.account.id}`; }

  // —— 会话常驻 ——
  async ensureSession() {
    this.touch();
    if (this.page && !this.page.isClosed()) {
      try { await this.page.evaluate(() => 1); return this.page; } catch (_) { this.context = null; this.page = null; }
    }
    if (!this.chromium) this.chromium = (await import('playwright-core')).chromium;
    const { options, usingRealChrome } = launchOptions({ headless: this.headless, bundledChromium: this.bundledChromium, background: this.background, preferBundled: this.background });
    this.log(this.background ? '在后台打开抖音（窗口不可见，需要验证时会放进弹窗里）' : usingRealChrome ? '使用本机 Chrome 打开抖音（同一个窗口会在本次找对标中一直复用）' : '本机未安装 Chrome，使用内置浏览器');
    this.context = await this.chromium.launchPersistentContext(this.account.profileDir, options);
    await this.context.addInitScript(STEALTH_INIT_SCRIPT);
    this.page = this.context.pages()[0] || (await this.context.newPage());
    this.human = await humanize(this.page, this.humanOpts || {});
    this.context.on('close', () => { this.context = null; this.page = null; });
    await this.onSessionOpen?.();
    return this.page;
  }
  touch() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.close().catch(() => {}), SESSION_IDLE_MS);
    this.idleTimer.unref?.();
  }
  async close() { clearTimeout(this.idleTimer); const c = this.context; this.context = null; this.page = null; if (c) await c.close().catch(() => {}); }
  async bringToFront() { try { await this.page?.bringToFront(); } catch (_) {} }

  // —— 验证时把浏览器窗口本身放进弹窗（补充说明 2 §6）；通过 CDP 调窗口位置，不需要截图转发 ——
  async cdp() {
    if (!this.context?.newCDPSession || !this.page) return null;
    if (!this._cdp) { try { this._cdp = await this.context.newCDPSession(this.page); } catch (_) { return null; } }
    return this._cdp;
  }
  async setWindowBounds(bounds) {
    const c = await this.cdp();
    if (!c) return false;
    try {
      const { windowId } = await c.send('Browser.getWindowForTarget');
      await c.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await c.send('Browser.setWindowBounds', { windowId, bounds });
      return true;
    } catch (_) { return false; }
  }
  /** 屏幕坐标：把窗口放到弹窗里预留的位置并置前 */
  async placeWindow({ left, top, width, height }) {
    const ok = await this.setWindowBounds({ left: Math.round(left), top: Math.round(top), width: Math.max(320, Math.round(width)), height: Math.max(320, Math.round(height)) });
    if (ok) await this.bringToFront();
    return ok;
  }
  /** 验证完 / 关闭弹窗：放回屏幕外，继续在后台找 */
  async hideWindow() { return this.background ? this.setWindowBounds({ ...OFFSCREEN }) : false; }

  // —— 风控检测：子类可覆盖 pageRiskText() 提供更精准的检测 ——
  async pageRiskText() {
    if (!this.page) return '';
    try { return await this.page.evaluate(() => (document.body?.innerText || '').slice(0, 3000)); } catch { return ''; }
  }
  async detectRisk(extra = {}) {
    return classifySignal({ text: await this.pageRiskText(), emptyStreak: this.emptyStreak, ...extra });
  }

  /**
   * 所有对平台的自动动作都经过这里：风控检查 → 节流 → 执行 → 识别信号 → 静默重试/交互/冷却。
   * kind: 'action' | 'search'
   */
  async guarded(kind, label, fn, { retries = 2 } = {}) {
    // 上次验证弹窗被关掉 / 选了别的出路：下次真要用这个号时，先确认验证还在不在——在就再弹一次让用户处理，已经好了就直接恢复
    const st0 = this.risk.status().state;
    if ((st0 === 'paused_verify' || st0 === 'paused_login') && this.interact) {
      const kind0 = st0 === 'paused_login' ? 'login' : 'captcha';
      try { await this.ensureSession(); } catch (_) {}
      if ((await this.detectRisk()) === kind0) await this.handleInteraction(kind0); else this.risk.resolved();
    }
    this.risk.check();
    if (kind === 'search') {
      try { this.throttle.search(this.acct); }
      catch (e) { if (e.details?.cooldownUntil) this.risk.externalCooldown(e.details.reason, e.details.cooldownUntil); throw this.withStatus(e); }
    }
    for (let attempt = 0; ; attempt++) {
      await this.throttle.action(this.acct);
      this.touch();
      let result, err;
      try { result = await fn(); } catch (e) { err = e; }
      if (err?.code === ERR.NOT_IMPLEMENTED || err?.code === ERR.BAD_INPUT) throw err;
      const sig = await this.detectRisk(err?.httpStatus ? { httpStatus: err.httpStatus } : {});
      if (!sig && !err) { this.risk.tick(); return result; }
      if (sig === 'captcha' || sig === 'login') {
        this.risk.signal(sig);
        await this.handleInteraction(sig);
        continue; // 用户处理完：从同一个动作继续，进度不丢
      }
      if (sig && sig !== 'transient') {
        this.risk.signal(sig, label);
        throw this.withStatus(new AppError(ERR.RISK_CONTROL, `${label}时遇到平台限流`));
      }
      // 可静默恢复：页面没加载出来 / 偶发空结果 / 网络抖动 → 拟人等待后重试，不打扰用户
      if (attempt >= retries) throw err || new AppError(ERR.PROVIDER_ERROR, `${label}暂时没有结果`, { retryable: true });
      this.log(`${label}没有成功，稍等片刻自动重试（${attempt + 1}/${retries}）${err ? '：' + err.message : ''}`);
      await sleep(2000 + Math.random() * 3000);
      try { await this.page?.reload({ waitUntil: 'domcontentloaded', timeout: 20000 }); } catch (_) {}
    }
  }
  withStatus(e) { e.details = { ...(e.details || {}), ...this.risk.status(), platformAccountId: this.account.id }; return e; }

  async handleInteraction(kind) {
    await this.bringToFront();
    if (!this.interact) throw this.withStatus(new AppError(kind === 'login' ? ERR.NO_LOGIN : ERR.NEED_VERIFY, kind === 'login' ? '抖音登录已过期，请重新扫码' : '抖音需要安全验证'));
    const ok = await this.interact({ kind, page: this.page, platform: this.platform, accountId: this.account.id, clip: await this.interactionClip(kind), isResolved: () => this.isInteractionResolved(kind) });
    if (!ok) throw this.withStatus(new AppError(kind === 'login' ? ERR.NO_LOGIN : ERR.NEED_VERIFY, '验证未完成'));
    this.risk.resolved();
    this.emptyStreak = 0;
  }
  async interactionClip() { return null; }
  async isInteractionResolved(kind) { const s = await this.detectRisk(); return s !== kind; }

  notImplemented(what) { throw new AppError(ERR.NOT_IMPLEMENTED, `${this.platformName || this.platform}${what}即将支持`); }

  // —— 适配器接口（子类实现）——
  async login() { this.notImplemented('登录'); }
  async status() { return { loggedIn: false, risk: this.risk.status() }; }
  async search() { this.notImplemented('搜索'); }
  async sort() { return false; }
  async filterTime() { return false; }
  async filterDuration() { return false; }
  async nextPage() { this.notImplemented('翻页'); }
  async openDetail() { this.notImplemented('打开详情'); }
  async readComments() { this.notImplemented('读评论'); }
  async download() { this.notImplemented('下载'); }
  normalize(raw) { return raw; }
}
