// 反检测（所有平台共用）。按补充要求：优先本机真实 Chrome、headful、持久化 profile；
// UA/视口/时区/语言取本机真实值，不伪造成别的设备（与灵感引擎随机 UA 不同，见 DECISIONS D27）。
import { existsSync } from 'node:fs';

export const STEALTH_ARGS = [
  '--disable-blink-features=AutomationControlled',
  '--no-first-run', '--no-default-browser-check', '--disable-infobars',
  '--disable-component-update', '--lang=zh-CN',
];

// 只抹掉自动化特征，不伪造设备指纹
export const STEALTH_INIT_SCRIPT = `(() => {
  try { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true }); } catch (e) {}
  if (!window.chrome) { window.chrome = { runtime: {}, app: {} }; }
  const q = window.navigator.permissions && window.navigator.permissions.query;
  if (q) window.navigator.permissions.query = (p) => (p && p.name === 'notifications' ? Promise.resolve({ state: Notification.permission }) : q.call(window.navigator.permissions, p));
})();`;

export function findLocalChrome() {
  const c = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', `${process.env.HOME}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`]
    : process.platform === 'win32'
      ? [`${process.env['PROGRAMFILES'] || 'C:\\Program Files'}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'}\\Google\\Chrome\\Application\\chrome.exe`, `${process.env.LOCALAPPDATA || ''}\\Google\\Chrome\\Application\\chrome.exe`]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium'];
  return c.find((p) => p && existsSync(p)) || null;
}

/** 后台不可见：窗口放在屏幕外（不是无头模式——无头更容易被识别），需要验证时再移进弹窗 */
export const OFFSCREEN = { left: -32000, top: -32000, width: 1280, height: 860 };

/**
 * 组装 launchPersistentContext 参数。
 * 补充说明 2 §6：客户端用内嵌 Chromium 在后台不可见地找对标（background=true、preferBundled=true）；
 * 命令行 / 开发时仍可用本机 Chrome 有界面运行。
 */
export function launchOptions({ headless = false, executablePath, bundledChromium, background = false, preferBundled = false } = {}) {
  const chrome = executablePath || (preferBundled && bundledChromium ? null : findLocalChrome());
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  return {
    usingRealChrome: !!chrome,
    options: {
      headless,
      ...(chrome ? { executablePath: chrome } : bundledChromium ? { executablePath: bundledChromium } : {}),
      args: background ? [...STEALTH_ARGS, `--window-position=${OFFSCREEN.left},${OFFSCREEN.top}`, `--window-size=${OFFSCREEN.width},${OFFSCREEN.height}`] : STEALTH_ARGS,
      ignoreDefaultArgs: ['--enable-automation'],
      locale: 'zh-CN',
      timezoneId: tz,
      viewport: null,         // 使用真实窗口尺寸（headful 时与本机一致）
      acceptDownloads: true,
    },
  };
}
