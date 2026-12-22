// 预加载：向前端暴露受限的客户端能力（window.ljClient），前端据此显示「客户端已连接」并完成配对。
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('ljClient', {
  isClient: true,
  state: () => ipcRenderer.invoke('lj:state'),
  logs: () => ipcRenderer.invoke('lj:logs'),
  pair: (token) => ipcRenderer.invoke('lj:pair', token),
  unpair: () => ipcRenderer.invoke('lj:unpair'),
  setServer: (url) => ipcRenderer.invoke('lj:setServer', url),
  showPlatformWindow: (opts) => ipcRenderer.invoke('lj:showPlatformWindow', opts),
  pickFile: (opts) => ipcRenderer.invoke('lj:pickFile', opts),
  /** 把抖音浏览器窗口本身放进验证弹窗的预留区域（rect 为页面 CSS 像素）；action='hide' 放回后台 */
  verifyView: (opts) => ipcRenderer.invoke('lj:verifyView', opts),
  /** 成片自动保存的本地文件夹：查看 / 更换 / 打开 */
  saveDir: () => ipcRenderer.invoke('lj:saveDir'),
  pickSaveDir: () => ipcRenderer.invoke('lj:pickSaveDir'),
  openSaveDir: () => ipcRenderer.invoke('lj:openSaveDir'),
  /** 导出到剪映：客户端直接下载工程并解压到剪映的草稿位置，用户只点一下 */
  jianyingDefaultRoot: () => ipcRenderer.invoke('lj:jianyingDefaultRoot'),
  installJianyingDraft: (opts) => ipcRenderer.invoke('lj:installJianyingDraft', opts),
  onState: (cb) => { const h = (_e, s) => cb(s); ipcRenderer.on('lj:state', h); return () => ipcRenderer.off('lj:state', h); },
  onLog: (cb) => { const h = (_e, s) => cb(s); ipcRenderer.on('lj:log', h); return () => ipcRenderer.off('lj:log', h); },
});
