// 抖音适配器：完整实现 login / search / sort / filterTime / filterDuration / nextPage / openDetail / readComments / download / normalize。
// 原则（补充要求）：页面内操作优先；被动监听接口响应取数据；会话常驻；所有动作经 BaseAdapter.guarded（节流 + 风控 + 静默重试）。
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { BaseAdapter } from '../common/base.js';
import { createNetCapture } from '../common/net-capture.js';
import { AppError, ERR, sleep } from '@lj/shared';
import { HOME, ENDPOINTS, SEL, LOGIN_COOKIES } from './selectors.js';
import { normalizeAweme, awemesFromSearch, commentsFromBody, commentSignal } from './normalize.js';

async function firstVisible(page, sels, timeout = 4000) {
  const list = Array.isArray(sels) ? sels : [sels];
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    for (const s of list) {
      const loc = page.locator(s).first();
      if (await loc.isVisible().catch(() => false)) return loc;
    }
    await sleep(250);
  }
  return null;
}

export class DouyinAdapter extends BaseAdapter {
  constructor(o) { super({ ...o, platform: 'douyin' }); this.platformName = '抖音'; this.lastKeyword = ''; this.seen = new Set(); }

  async onSessionOpen() {
    this.net = createNetCapture(this.page, ENDPOINTS);
    if (!/douyin\.com/.test(this.page.url())) await this.page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await this.human.read();
  }

  async pageRiskText() {
    const p = this.page;
    if (!p) return '';
    try {
      for (const s of SEL.captcha) if (await p.locator(s).first().isVisible().catch(() => false)) return '安全验证';
      const parts = await p.evaluate(() => {
        const pick = (q) => Array.from(document.querySelectorAll(q)).slice(0, 5).map((e) => e.innerText || '').join(' ');
        return [pick('[class*="toast"]'), pick('[class*="empty"]'), pick('[class*="verify"]'), pick('[id^="login-pannel"]')].join(' ').slice(0, 1500);
      });
      if (await this.loggedIn() === false && /登录/.test(parts)) return '请先登录';
      return parts;
    } catch { return ''; }
  }

  async loggedIn() {
    if (!this.context) return null;
    const cookies = await this.context.cookies('https://www.douyin.com').catch(() => []);
    return cookies.some((c) => LOGIN_COOKIES.includes(c.name) && c.value);
  }

  async interactionClip(kind) {
    const sels = kind === 'login' ? [...SEL.loginQr, ...SEL.loginPanel] : SEL.captcha;
    const loc = await firstVisible(this.page, sels, 2000);
    const box = loc ? await loc.boundingBox().catch(() => null) : null;
    if (!box) return null;
    const pad = 24;
    return { x: Math.max(0, box.x - pad), y: Math.max(0, box.y - pad), width: box.width + pad * 2, height: box.height + pad * 2 };
  }
  async isInteractionResolved(kind) {
    if (kind === 'login') return (await this.loggedIn()) === true;
    for (const s of SEL.captcha) if (await this.page.locator(s).first().isVisible().catch(() => false)) return false;
    return true;
  }

  // —— 登录：打开抖音首页，未登录则弹出登录面板，通过验证映射把二维码交给用户扫 ——
  async login() {
    await this.ensureSession();
    if (await this.loggedIn()) return { loggedIn: true };
    const btn = await firstVisible(this.page, SEL.loginButton, 5000);
    if (btn) await this.human.clickLocator(btn);
    await this.handleInteraction('login');
    return { loggedIn: true };
  }
  async status() {
    const loggedIn = this.context ? await this.loggedIn() : null;
    return { loggedIn, sessionOpen: !!this.page, risk: this.risk.status() };
  }

  /** 搜索：在页面的搜索框里逐字输入，回车/点按钮；被动收集搜索接口响应 */
  async search(keyword) {
    await this.ensureSession();
    if (!(await this.loggedIn())) await this.handleInteraction('login');
    return this.guarded('search', `搜索「${keyword}」`, async () => {
      this.net.drain('search');
      const since = Date.now();
      const input = await firstVisible(this.page, SEL.searchInput, 8000);
      if (input) {
        await this.human.typeInto(input, keyword);
        const btn = await firstVisible(this.page, SEL.searchButton, 1500);
        if (btn) await this.human.clickLocator(btn); else await this.page.keyboard.press('Enter');
      } else {
        // 兜底：页面结构变化找不到搜索框时才直接跳转（记录日志，便于校准选择器）
        this.log('没找到搜索框，改用地址栏搜索（请校准 selectors.js）');
        await this.page.goto(`${HOME}search/${encodeURIComponent(keyword)}?type=video`, { waitUntil: 'domcontentloaded' });
      }
      // 切到「视频」标签，只看视频
      const tab = await firstVisible(this.page, SEL.videoTab, 3000);
      if (tab) await this.human.clickLocator(tab);
      this.lastKeyword = keyword;
      return this.collect(since);
    });
  }

  /** 收集 since 之后的搜索响应 → normalize → 过滤图文 */
  async collect(since) {
    const first = await this.net.waitFor('search', { since, timeoutMs: this.netTimeoutMs || 15000 });
    await this.human.read();
    const recs = this.net.drain('search').filter((r) => r.at >= since);
    if (first && !recs.includes(first)) recs.unshift(first);
    const items = [];
    let images = 0;
    for (const r of recs) {
      if (r.body?.status_code && r.body.status_code !== 0) { const e = new AppError(ERR.RISK_CONTROL, r.body.status_msg || '接口风控'); e.httpStatus = 403; throw e; }
      for (const a of awemesFromSearch(r.body)) {
        const it = normalizeAweme(a);
        if (!it) continue;
        if (it.type !== 'video') { images++; continue; }
        if (this.seen.has(it.id)) continue;
        this.seen.add(it.id);
        this.cache.set('douyin', it.id, { ...(this.cache.get('douyin', it.id) || {}), ...it });
        items.push(it);
      }
    }
    this.emptyStreak = items.length ? 0 : this.emptyStreak + 1;
    if (!items.length && !recs.length) throw new AppError(ERR.PROVIDER_ERROR, '页面没有加载出结果', { retryable: true });
    return { items, filteredImagePosts: images, hasMore: recs.some((r) => r.body?.has_more) };
  }

  async clickOption(openSel, optionSel, label) {
    await this.ensureSession();
    return this.guarded('action', label, async () => {
      const since = Date.now();
      const open = await firstVisible(this.page, openSel, 4000);
      if (!open) return { ok: false, items: [] };
      await this.human.clickLocator(open);
      const opt = await firstVisible(this.page, optionSel, 4000);
      if (!opt) { await this.page.keyboard.press('Escape').catch(() => {}); return { ok: false, items: [] }; }
      await this.human.clickLocator(opt);
      this.seen.clear();
      const r = await this.collect(since).catch(() => ({ items: [] }));
      return { ok: true, ...r };
    });
  }
  sort(mode) { return this.clickOption(SEL.filterButton, SEL.sortOption[mode] || SEL.sortOption.most_liked, '切换排序'); }
  filterTime(range) { return this.clickOption(SEL.filterButton, SEL.timeOption[range] || SEL.timeOption.half_year, '切换发布时间'); }
  filterDuration(range) { return this.clickOption(SEL.filterButton, SEL.durationOption[range] || SEL.durationOption.under_1m, '切换视频时长'); }

  /** 翻页：多段小幅滚动触发加载更多，不重新搜索 */
  async nextPage() {
    await this.ensureSession();
    return this.guarded('action', '向下翻页', async () => {
      const since = Date.now();
      await this.human.scroll(1);
      await this.human.scroll(1);
      return this.collect(since);
    });
  }

  /** 打开详情：点击列表里的卡片（页面内操作），按视频时长「看」一会儿，再关闭回到列表 */
  async openDetail(id) {
    await this.ensureSession();
    const cached = this.cache.get('douyin', id);
    if (cached?.detailRead) return cached; // 缓存复用：不重复打开
    return this.guarded('action', '打开视频详情', async () => {
      this.net.drain('detail');
      const since = Date.now();
      const card = await firstVisible(this.page, SEL.cardById(id), 3000);
      let navigated = false;
      if (card) await this.human.clickLocator(card);
      else { this.log('列表里没找到这条，改为直接打开详情页'); await this.page.goto(`${HOME}video/${id}`, { waitUntil: 'domcontentloaded' }); navigated = true; }
      const rec = await this.net.waitFor('detail', { since, timeoutMs: this.netTimeoutMs || 15000 });
      const it = normalizeAweme(rec?.body?.aweme_detail) || cached;
      if (!it) throw new AppError(ERR.PROVIDER_ERROR, '详情没有加载出来', { retryable: true });
      await this.human.watch(it.durationSec);
      const merged = this.cache.merge('douyin', id, { ...it, detailRead: true });
      // 关闭详情回到列表
      if (navigated) await this.page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
      else { const close = await firstVisible(this.page, SEL.closeDetail, 1500); if (close) await this.human.clickLocator(close); else await this.page.keyboard.press('Escape').catch(() => {}); }
      return merged;
    });
  }

  async readComments(id) {
    await this.ensureSession();
    const cached = this.cache.get('douyin', id);
    if (cached?.commentsRead) return cached;
    return this.guarded('action', '读评论', async () => {
      this.net.drain('comments');
      const since = Date.now();
      const card = await firstVisible(this.page, SEL.cardById(id), 3000);
      let navigated = false;
      if (card) await this.human.clickLocator(card);
      else { await this.page.goto(`${HOME}video/${id}`, { waitUntil: 'domcontentloaded' }); navigated = true; }
      const btn = await firstVisible(this.page, SEL.commentButton, 5000);
      if (btn) await this.human.clickLocator(btn);
      const rec = await this.net.waitFor('comments', { since, timeoutMs: this.netTimeoutMs || 12000 });
      await this.human.scroll(1);
      const recs = [...new Set([rec, ...this.net.drain('comments')].filter(Boolean))];
      const comments = recs.flatMap((r) => commentsFromBody(r.body));
      const sig = commentSignal(comments);
      const merged = this.cache.merge('douyin', id, { commentsRead: true, commentText: sig.text, commentIntent: sig.intentCount, commentSample: comments.slice(0, 20) });
      if (navigated) await this.page.goBack().catch(() => {}); else await this.page.keyboard.press('Escape').catch(() => {});
      return merged;
    });
  }

  /**
   * 下载：只在最终选中后调用；单线程；复用详情缓存里的播放地址，用浏览器会话（cookie/Referer）下载。
   */
  async download(item, dest, { onProgress } = {}) {
    await this.ensureSession();
    let it = this.cache.get('douyin', item.id) || item;
    if (!it.video?.playUrl) it = await this.openDetail(item.id);
    const url = it.video?.playUrl;
    if (!url) throw new AppError(ERR.PROVIDER_ERROR, '没有拿到视频地址');
    return this.guarded('action', '下载对标视频', async () => {
      mkdirSync(dirname(dest), { recursive: true });
      const resp = await this.context.request.get(url, { headers: { Referer: HOME }, timeout: 180000, maxRedirects: 5 });
      if (!resp.ok()) { const e = new AppError(ERR.PROVIDER_ERROR, `下载失败 HTTP ${resp.status()}`, { retryable: true }); e.httpStatus = resp.status(); throw e; }
      const body = await resp.body();
      writeFileSync(dest, body);
      onProgress?.({ bytes: body.length });
      if (statSync(dest).size < 10_000) throw new AppError(ERR.PROVIDER_ERROR, '下载的文件太小，可能被拦截', { retryable: true });
      return { file: dest, bytes: body.length, item: it };
    }, { retries: 2 });
  }

  normalize(raw) { return normalizeAweme(raw); }
}
