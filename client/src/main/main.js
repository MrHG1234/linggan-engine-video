// Electron 主进程：主窗口加载服务端前端；后台运行本机代理（抖音适配器 + 本地 ffmpeg）；托盘常驻。
import { app, BrowserWindow, Tray, Menu, ipcMain, Notification, safeStorage, shell, nativeImage, dialog } from 'electron';
import { join } from 'node:path';
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Agent } from '../agent/agent.js';
import { PlatformManager } from '../adapters/manager.js';
import { setBinaries } from '@lj/media';

// 默认服务器：环境变量 > 打包时写入的 dist/defaults.json（SERVER_URL=… bash scripts/package-mac.sh）> 本机
const PACKED_DEFAULTS = (() => { try { return JSON.parse(readFileSync(join(__dirname, 'defaults.json'), 'utf8')); } catch { return {}; } })();
const DEFAULT_SERVER = process.env.SERVER_URL || PACKED_DEFAULTS.serverUrl || 'http://127.0.0.1:8790';
let win = null, tray = null, agent = null, manager = null;
let currentVerify = null; // 正在验证的抖音号（用于把它的浏览器窗口放进弹窗）
const state = { connected: false, paired: false, error: '', logs: [] };

const userData = () => app.getPath('userData');
const settingsFile = () => join(userData(), 'settings.json');
function loadSettings() { try { return JSON.parse(readFileSync(settingsFile(), 'utf8')); } catch { return {}; } }
function saveSettings(s) { mkdirSync(userData(), { recursive: true }); writeFileSync(settingsFile(), JSON.stringify(s, null, 1)); }
function settings() {
  const s = loadSettings();
  if (!s.deviceId) { s.deviceId = randomUUID(); saveSettings(s); }
  return { serverUrl: DEFAULT_SERVER, ...s };
}
function readToken() {
  const s = loadSettings();
  if (!s.tokenEnc) return null;
  try { return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(s.tokenEnc, 'base64')) : Buffer.from(s.tokenEnc, 'base64').toString(); } catch { return null; }
}
function writeToken(token) {
  const s = loadSettings();
  s.tokenEnc = token ? (safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(token) : Buffer.from(token)).toString('base64') : undefined;
  saveSettings(s);
}
function log(m) { state.logs = [...state.logs.slice(-199), { at: Date.now(), m }]; win?.webContents.send('lj:log', { at: Date.now(), m }); }
function pushState() { win?.webContents.send('lj:state', publicState()); updateTray(); }
const publicState = () => ({ connected: state.connected, paired: state.paired, error: state.error, version: app.getVersion(), platform: process.platform, serverUrl: settings().serverUrl });

/** 成片自动保存的本地文件夹（默认：系统「影片」文件夹下的「灵感引擎成片」；设置里可改） */
function saveDir() { return loadSettings().saveDir || join(app.getPath('videos'), '灵感引擎成片'); }

/** 剪映专业版默认的草稿位置（用户可在第一次导出时改） */
function jianyingDefaultRoot() {
  const tail = ['User Data', 'Projects', 'com.lveditor.draft'];
  if (process.platform === 'darwin') return join(app.getPath('home'), 'Movies', 'JianyingPro', ...tail);
  const local = process.env.LOCALAPPDATA || join(app.getPath('home'), 'AppData', 'Local');
  return join(local, 'JianyingPro', ...tail);
}

/** 把剪映工程解压到草稿位置（Windows 用 PowerShell Expand-Archive，macOS 用 unzip） */
const execFileP = promisify(execFile);
async function unzipTo(zipPath, dest) {
  if (process.platform === 'win32') {
    const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
    await execFileP('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `Expand-Archive -LiteralPath ${q(zipPath)} -DestinationPath ${q(dest)} -Force`], { windowsHide: true, timeout: 120000 });
  } else {
    await execFileP('unzip', ['-o', zipPath, '-d', dest], { timeout: 120000 });
  }
}

function resourcesPath(...p) { return app.isPackaged ? join(process.resourcesPath, ...p) : join(app.getAppPath(), ...p); }
function bundledChromium() {
  const cands = process.platform === 'darwin'
    ? [resourcesPath('chromium', 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'), resourcesPath('chromium', 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')]
    : [resourcesPath('chromium', 'chrome-win', 'chrome.exe'), resourcesPath('chromium', 'chrome-win64', 'chrome.exe')];
  return cands.find(existsSync) || null;
}

async function startAgent() {
  const token = readToken();
  state.paired = !!token;
  if (!token) { pushState(); return; }
  if (agent) agent.stop();
  const s = settings();
  // 内嵌 Chromium 在后台不可见地找对标（补充说明 2 §6）；没有随包 Chromium 时退回本机 Chrome，同样放在屏幕外
  manager = manager || new PlatformManager({ dataDir: join(userData(), 'platforms'), log, bundledChromium: bundledChromium(), throttleLimits: s.throttle || {}, background: s.backgroundBrowser !== false });
  agent = new Agent({ serverUrl: s.serverUrl, token, deviceId: s.deviceId, version: app.getVersion(), manager, log, workDir: join(app.getPath('temp'), 'lingjing-agent'), saveDir: () => saveDir(),
    onState: (x) => { state.connected = !!x.connected; state.error = x.error || ''; pushState(); } });
  // 验证映射时：系统通知 + 把主窗口拉到前面，让商家看到验证弹窗
  const inner = agent.interact.bind(agent);
  agent.interact = async (req) => {
    new Notification({ title: req.kind === 'login' ? '抖音需要扫码登录' : '抖音需要验证一下', body: '在弹窗里完成就会接着找' }).show();
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
    currentVerify = { platform: req.platform, accountId: req.accountId };
    try { return await inner(req); }
    finally {
      // 验证结束：浏览器窗口放回屏幕外，继续在后台找
      try { await manager.adapter(req.platform, req.accountId).hideWindow(); } catch (_) {}
      currentVerify = null;
    }
  };
  manager.interact = agent.interact;
  for (const ad of manager.adapters.values()) ad.interact = agent.interact;
  try { await agent.start(); } catch (e) { state.error = e.message; if (e.status === 401) { writeToken(null); state.paired = false; } pushState(); }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1100, minHeight: 720, title: '灵感引擎·短视频版', backgroundColor: '#0B0B10',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: { preload: join(app.getAppPath(), 'dist', 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadURL(settings().serverUrl).catch(() => win.loadFile(join(app.getAppPath(), 'build', 'offline.html')));
  win.webContents.on('did-fail-load', () => win.loadFile(join(app.getAppPath(), 'build', 'offline.html')));
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  win.on('close', (e) => { if (!app.isQuitting) { e.preventDefault(); win.hide(); } });
}

function updateTray() {
  if (!tray) return;
  tray.setToolTip(`灵感引擎·短视频版 — ${state.connected ? '已连接' : state.paired ? '连接中…' : '未配对'}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: state.connected ? '● 已连接服务端' : '○ 未连接', enabled: false },
    { label: '打开主窗口', click: () => { win?.show(); win?.focus(); } },
    { label: '连接设置…（服务器地址 / 手动配对）', click: () => { win?.loadFile(join(app.getAppPath(), 'build', 'offline.html'), { query: { settings: '1' } }); win?.show(); win?.focus(); } },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
  ]));
}

app.whenReady().then(async () => {
  if (app.isPackaged) {
    const exe = process.platform === 'win32' ? '.exe' : '';
    const ff = resourcesPath('bin', `ffmpeg${exe}`), fp = resourcesPath('bin', `ffprobe${exe}`);
    setBinaries({ ffmpeg: existsSync(ff) ? ff : undefined, ffprobe: existsSync(fp) ? fp : undefined });
  }
  ipcMain.handle('lj:state', () => publicState());
  ipcMain.handle('lj:logs', () => state.logs);
  ipcMain.handle('lj:pair', async (_e, token) => { writeToken(String(token || '')); await startAgent(); return publicState(); });
  ipcMain.handle('lj:unpair', async () => { writeToken(null); agent?.stop(); state.paired = false; state.connected = false; pushState(); return publicState(); });
  ipcMain.handle('lj:setServer', async (_e, url) => { const s = loadSettings(); s.serverUrl = String(url); saveSettings(s); win?.loadURL(s.serverUrl); await startAgent(); return publicState(); });
  ipcMain.handle('lj:showPlatformWindow', async (_e, { platform = 'douyin', accountId } = {}) => { if (!manager) return false; const ad = manager.adapter(platform, accountId); await ad.ensureSession(); await ad.bringToFront(); return true; });
  /**
   * 验证弹窗：前端告诉我们弹窗里预留区域的位置（页面 CSS 像素），我们把那个抖音号的浏览器窗口本身摆进去；
   * 弹窗关闭 / 验证结束时放回屏幕外。窗口移动、缩放时前端会重新发位置。
   */
  ipcMain.handle('lj:verifyView', async (_e, { action, rect } = {}) => {
    if (!manager || !currentVerify) return false;
    const ad = manager.adapter(currentVerify.platform, currentVerify.accountId);
    if (action === 'hide' || !rect || !win) return ad.hideWindow();
    const cb = win.getContentBounds();
    const z = win.webContents.getZoomFactor();
    return ad.placeWindow({ left: cb.x + rect.x * z, top: cb.y + rect.y * z, width: rect.width * z, height: rect.height * z });
  });
  ipcMain.handle('lj:saveDir', () => saveDir());
  ipcMain.handle('lj:pickSaveDir', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: saveDir() });
    if (r.canceled || !r.filePaths[0]) return saveDir();
    const st = loadSettings(); st.saveDir = r.filePaths[0]; saveSettings(st); return st.saveDir;
  });
  ipcMain.handle('lj:openSaveDir', () => shell.openPath(saveDir()));
  ipcMain.handle('lj:jianyingDefaultRoot', () => jianyingDefaultRoot());
  /**
   * 导出到剪映（一键）：用已登录的会话把工程 zip 拉下来，解压到剪映的「草稿位置」。
   * 返回 { ok: true } 或 { ok: false, error }（error 是给客户看的一句话）。
   */
  ipcMain.handle('lj:installJianyingDraft', async (_e, { projectId, renderId, root: rawRoot } = {}) => {
    try {
      const pid = String(projectId || ''), rid = String(renderId || '');
      let root = String(rawRoot || '').trim();
      if (!pid || !rid) return { ok: false, error: '不知道要导出哪一条成片' };
      if (!root) return { ok: false, error: '先确认剪映的草稿位置' };
      if (root.startsWith('~/')) root = join(app.getPath('home'), root.slice(2));
      if (!win) return { ok: false, error: '稍后再试一下' };
      const base = settings().serverUrl.replace(/\/+$/, '');
      const cookies = await win.webContents.session.cookies.get({ url: base });
      const cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      const url = `${base}/api/projects/${encodeURIComponent(pid)}/jianying.zip?render=${encodeURIComponent(rid)}&root=${encodeURIComponent(root)}`;
      const res = await fetch(url, { headers: cookie ? { cookie } : {} });
      if (!res.ok) {
        let msg = '';
        try { msg = (await res.json())?.error?.message || ''; } catch (_) {}
        return { ok: false, error: msg || '剪映工程没生成出来，稍后再试' };
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) return { ok: false, error: '剪映工程没生成出来，稍后再试' };
      mkdirSync(root, { recursive: true });
      const zipPath = join(app.getPath('temp'), `lj-jianying-${Date.now()}.zip`);
      writeFileSync(zipPath, buf);
      try { await unzipTo(zipPath, root); }
      finally { try { unlinkSync(zipPath); } catch (_) {} }
      return { ok: true };
    } catch (e) {
      log(`剪映导出失败：${e?.message || e}`);
      return { ok: false, error: '剪映工程没装进去，稍后再试' };
    }
  });
  ipcMain.handle('lj:pickFile', async (_e, opts = {}) => { const r = await dialog.showOpenDialog(win, { properties: ['openFile'], ...opts }); return r.canceled ? null : r.filePaths[0]; });
  createWindow();
  const icon = existsSync(join(app.getAppPath(), 'build', 'tray.png')) ? nativeImage.createFromPath(join(app.getAppPath(), 'build', 'tray.png')) : nativeImage.createEmpty();
  tray = new Tray(icon);
  tray.on('click', () => { win?.show(); win?.focus(); });
  updateTray();
  await startAgent();
});
app.on('activate', () => { win?.show(); });
app.on('before-quit', async () => { app.isQuitting = true; agent?.stop(); await manager?.closeAll(); });
app.on('window-all-closed', () => {});
