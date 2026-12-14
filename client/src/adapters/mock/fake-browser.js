// Mock 浏览器：模拟 Playwright 的 chromium/context/page 最小接口，让「真实的抖音适配器 + 拟人层 + 节流 + 风控」
// 在没有真实浏览器和抖音账号时也能完整跑通（端到端 mock 与单元测试用）。
// 行为：在搜索框输入并回车 → 推送搜索接口响应；点筛选项 → 推送排序后的结果；滚动到一定距离 → 推送下一页；
// 点卡片 → 推送详情；点评论 → 推送评论；可配置在第 N 次搜索后弹出验证码，用户在映射弹窗里拖动后消失。
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { searchBody, detailBody, commentsBody, synthAweme, scenesFor } from './fixtures.js';

export function makeFakeChromium({ timeScale = 0.02, captchaAfterSearches = 0, captchaAt = [], loggedIn = true, videoDir = join(tmpdir(), 'lj-mock-douyin'), synthVideo } = {}) {
  const state = { searches: 0, captcha: false, captchaShownOnce: false, loggedIn, keyword: '', page: 0, sort: 'general', scrollAcc: 0, filterOpen: false, items: new Map(), detailOpen: null, launches: 0 };
  const fire = (page, url, body) => setTimeout(() => page.emit('response', { url: () => url, status: () => 200, json: async () => body }), 5);

  function makePage(context) {
    const page = new EventEmitter();
    let url = 'about:blank', closed = false, input = '';
    const pushSearch = () => {
      const body = searchBody(state.keyword, state.page, state.sort);
      for (const d of body.data) state.items.set(d.aweme_info.aweme_id, d.aweme_info);
      fire(page, `https://www.douyin.com/aweme/v1/web/search/item/?keyword=${encodeURIComponent(state.keyword)}&offset=${state.page * 10}`, body);
    };
    const sel = (s) => String(s);
    const visible = (s) => {
      s = sel(s);
      if (/captcha|verifycenter/.test(s)) return state.captcha;
      if (/login-pannel|qrcode|二维码/.test(s)) return !state.loggedIn;
      if (/searchbar-input|placeholder\*="搜索"/.test(s)) return true;
      if (/searchbar-button/.test(s)) return true;
      if (/text=筛选/.test(s)) return !!state.keyword;
      if (/text=(最多点赞|最新发布|综合排序|一天内|一周内|半年内|不限|1分钟以下|1-5分钟)/.test(s)) return state.filterOpen;
      if (/text=视频/.test(s)) return !!state.keyword;
      if (/\/video\/(\d+)/.test(s)) return state.items.has(s.match(/\/video\/(\d+)/)[1]);
      if (/feed-comment-icon/.test(s)) return !!state.detailOpen;
      if (/video-detail-close/.test(s)) return !!state.detailOpen;
      if (/login-button/.test(s)) return !state.loggedIn;
      return false;
    };
    const click = async (s) => {
      s = sel(s);
      if (/searchbar-button/.test(s)) { doSearch(); return; }
      if (/text=筛选/.test(s)) { state.filterOpen = true; return; }
      const m = s.match(/text=(最多点赞|最新发布|综合排序)/);
      if (m) { state.sort = { 最多点赞: 'most_liked', 最新发布: 'latest', 综合排序: 'general' }[m[1]]; state.page = 0; state.filterOpen = false; pushSearch(); return; }
      if (/text=(一天内|一周内|半年内|不限|1分钟以下|1-5分钟)/.test(s)) { state.filterOpen = false; state.page = 0; pushSearch(); return; }
      const v = s.match(/\/video\/(\d+)/);
      if (v) { state.detailOpen = v[1]; fire(page, `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${v[1]}`, detailBody(state.items.get(v[1]))); return; }
      if (/feed-comment-icon/.test(s)) { fire(page, `https://www.douyin.com/aweme/v1/web/comment/list/?aweme_id=${state.detailOpen}`, commentsBody(state.detailOpen)); return; }
      if (/video-detail-close/.test(s)) { state.detailOpen = null; return; }
      if (/login-button/.test(s)) return;
    };
    const doSearch = () => {
      state.keyword = input; state.page = 0; state.sort = 'general'; state.searches++;
      if (captchaAfterSearches && state.searches === captchaAfterSearches && !state.captchaShownOnce) { state.captcha = true; state.captchaShownOnce = true; return; }
      if (captchaAt.includes(state.searches) && state.searches !== captchaAfterSearches) { state.captcha = true; return; } // 第 N 次搜索再弹一次（测试弹窗出路）
      pushSearch();
    };
    const locator = (s) => {
      const loc = {
        first: () => loc,
        isVisible: async () => visible(s),
        waitFor: async () => { if (!visible(s)) throw new Error('not visible ' + s); },
        scrollIntoViewIfNeeded: async () => {},
        boundingBox: async () => (visible(s) ? { x: 100, y: 100, width: 200, height: 40 } : null),
        click: async () => click(s),
        press: async (k) => { if (k === 'Backspace') input = ''; if (k === 'Enter') doSearch(); },
        fill: async (v) => { input = v; },
        inputValue: async () => input,
        _sel: s,
      };
      return loc;
    };
    let lastLocator = null, pressed = false, dragDist = 0, lastPos = null;
    Object.assign(page, {
      url: () => url,
      isClosed: () => closed,
      goto: async (u) => { url = u; const m = u.match(/\/video\/(\d+)/); if (m) { if (!state.items.has(m[1])) state.items.set(m[1], synthAweme('详情', 0)); state.detailOpen = m[1]; fire(page, `https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=${m[1]}`, detailBody(state.items.get(m[1]))); } const sm = u.match(/\/search\/([^?]+)/); if (sm) { input = decodeURIComponent(sm[1]); doSearch(); } },
      goBack: async () => { state.detailOpen = null; },
      reload: async () => { if (state.keyword && !state.captcha) pushSearch(); },
      waitForTimeout: (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms * timeScale))),
      evaluate: async (fn) => { if (typeof fn === 'function' && /innerText/.test(fn.toString())) return state.captcha ? '请完成下列验证' : ''; return 1; },
      locator: (s) => { lastLocator = locator(s); return lastLocator; },
      bringToFront: async () => {},
      screenshot: async () => Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64'),
      keyboard: { type: async (ch) => { input += ch; }, press: async (k) => { if (k === 'Enter') doSearch(); if (k === 'Escape') { state.detailOpen = null; state.filterOpen = false; } } },
      mouse: {
        move: async (x, y) => { if (pressed && lastPos) dragDist += Math.hypot(x - lastPos.x, y - lastPos.y); lastPos = { x, y }; },
        down: async () => { pressed = true; dragDist = 0; },
        up: async () => {
          pressed = false;
          if (state.captcha && dragDist > 80) { state.captcha = false; pushSearch(); }
          else if (lastLocator) await click(lastLocator._sel);
        },
        wheel: async (_x, dy) => { state.scrollAcc += dy; if (state.scrollAcc > 1200 && state.keyword && !state.detailOpen) { state.scrollAcc = 0; state.page++; pushSearch(); } },
      },
      context: () => context,
    });
    page.close = async () => { closed = true; };
    return page;
  }

  const chromium = {
    state,
    async launchPersistentContext() {
      state.launches++;
      const ctx = new EventEmitter();
      const page = makePage(ctx);
      Object.assign(ctx, {
        pages: () => [page], newPage: async () => page, addInitScript: async () => {},
        cookies: async () => (state.loggedIn ? [{ name: 'sessionid', value: 'mock' }] : []),
        close: async () => { ctx.emit('close'); },
        request: {
          get: async (u) => {
            const id = (u.match(/mock\/(\d+)\.mp4/) || [])[1] || 'x';
            mkdirSync(videoDir, { recursive: true });
            const f = join(videoDir, `${id}.mp4`);
            if (!existsSync(f)) {
              const a = state.items.get(id);
              await synthVideo(f, { scenes: scenesFor(id, a ? a.video.duration / 1000 : 14) });
            }
            const buf = readFileSync(f);
            return { ok: () => true, status: () => 200, body: async () => buf };
          },
        },
      });
      // 模拟扫码登录：登录面板出现后由交互回调「扫码」
      ctx.simulateLogin = () => { state.loggedIn = true; };
      return ctx;
    },
  };
  return chromium;
}
