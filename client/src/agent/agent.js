// 本机代理：注册 → 心跳 → 长轮询领取命令 → 执行（平台适配器 / 本地 ffmpeg）→ 回报。
// 与 Electron 无关，可在 Electron 主进程、命令行、服务端内嵌 mock 中复用。
import { hostname, platform as osPlatform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, rmSync, readFileSync } from 'node:fs';
import { sleep, ERR } from '@lj/shared';
import { prepVideo, uploadPrep } from './prep.js';

export class Agent {
  constructor({ serverUrl, token, deviceId, name = hostname(), version = '1.0.0', manager, log = console.log, fetchImpl = fetch, workDir = join(tmpdir(), 'lj-agent'), onState = () => {}, saveDir = null }) {
    this.saveDir = saveDir; // 成片自动保存到本地的文件夹（函数或字符串；设置里可改）
    Object.assign(this, { serverUrl: serverUrl.replace(/\/$/, ''), token, deviceId, name, version, manager, log, fetchImpl, workDir, onState });
    this.running = false; this.busy = 0; this.agentId = null; this.lastError = null;
    this.manager.interact = (req) => this.interact(req);
    for (const ad of this.manager.adapters.values()) ad.interact = this.manager.interact;
  }

  async api(path, { method = 'GET', body, timeoutMs = 40000, raw = false } = {}) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await this.fetchImpl(this.serverUrl + path, { method, signal: ac.signal, headers: { Authorization: `Bearer ${this.token}`, ...(body !== undefined ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}) }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
      const text = await r.text();
      const data = text ? JSON.parse(text) : null;
      if (!r.ok) throw Object.assign(new Error(data?.error?.message || `HTTP ${r.status}`), { status: r.status, code: data?.error?.code });
      return data;
    } finally { clearTimeout(t); }
  }

  async start() {
    if (this.running) return;
    this.running = true;
    mkdirSync(this.workDir, { recursive: true });
    const reg = await this.api('/api/agent/register', { method: 'POST', body: { deviceId: this.deviceId, name: this.name, os: osPlatform(), version: this.version } });
    this.agentId = reg.agentId;
    this.log(`已连接服务端（设备 ${this.name}）`);
    this.onState({ connected: true });
    this.heartbeatLoop();
    this.commandLoop();
  }
  stop() { this.running = false; this.onState({ connected: false }); }

  async heartbeatLoop() {
    while (this.running) {
      try { await this.api('/api/agent/heartbeat', { method: 'POST', body: { agentId: this.agentId, busy: this.busy > 0, platforms: await this.manager.status() } }); this.onState({ connected: true }); }
      catch (e) { this.onState({ connected: false, error: e.message }); }
      await sleep(10000);
    }
  }
  async pushStatus() { try { await this.api('/api/agent/heartbeat', { method: 'POST', body: { agentId: this.agentId, busy: this.busy > 0, platforms: await this.manager.status() } }); } catch (_) {} }

  async commandLoop() {
    let backoff = 1000;
    while (this.running) {
      try {
        const r = await this.api(`/api/agent/commands?agentId=${this.agentId}&wait=25`, { timeoutMs: 35000 });
        backoff = 1000;
        for (const cmd of r.commands || []) this.execute(cmd); // 不 await：长命令（下载）不阻塞领取；平台动作由适配器内部串行节流
      } catch (e) {
        if (e.status === 401) { this.log('客户端登录已失效，请在客户端重新登录'); this.stop(); return; }
        await sleep(backoff); backoff = Math.min(30000, backoff * 2);
      }
    }
  }

  async execute(cmd) {
    this.busy++;
    const progress = (p) => this.api(`/api/agent/commands/${cmd.id}/progress`, { method: 'POST', body: p }).catch(() => {});
    try {
      const data = await this.handle(cmd, progress);
      await this.api(`/api/agent/commands/${cmd.id}/result`, { method: 'POST', body: { ok: true, data } });
    } catch (e) {
      this.log(`命令 ${cmd.type} 失败：${e.message}`);
      await this.api(`/api/agent/commands/${cmd.id}/result`, { method: 'POST', body: { ok: false, error: { code: e.code || 'CLIENT_ERROR', message: e.message, details: e.details } } }).catch(() => {});
    } finally { this.busy--; this.pushStatus(); }
  }

  async handle(cmd, progress) {
    const p = cmd.payload || {};
    const m = this.manager;
    const ad = () => m.adapter(p.platform || 'douyin', p.accountId || null);
    switch (cmd.type) {
      case 'platform.status': return m.status();
      // 成片自动存到本地文件夹（补充说明 2 §7）
      case 'file.saveLocal': {
        const dir = typeof this.saveDir === 'function' ? this.saveDir() : this.saveDir || join(this.workDir, 'saved');
        const { mkdirSync, writeFileSync, existsSync } = await import('node:fs');
        mkdirSync(dir, { recursive: true });
        const safe = String(p.filename || '成片.mp4').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80);
        let file = join(dir, safe);
        for (let i = 2; existsSync(file); i++) file = join(dir, safe.replace(/(\.mp4)?$/, `-${i}.mp4`));
        const r = await this.fetchImpl(p.url);
        if (!r.ok) throw new Error(`下载成片失败 HTTP ${r.status}`);
        writeFileSync(file, Buffer.from(await r.arrayBuffer()));
        return { path: file };
      }
      case 'platform.accounts': {
        if (p.action === 'add') { const a = m.addAccount(p.platform || 'douyin', p.nickname); await m.adapter(a.platform, a.id).login(); return { account: a, status: await m.status() }; }
        if (p.action === 'remove') m.removeAccount(p.platform || 'douyin', p.accountId);
        if (p.action === 'setDefault') m.setDefault(p.platform || 'douyin', p.accountId);
        if (p.action === 'rename') m.rename(p.platform || 'douyin', p.accountId, p.nickname);
        return m.status();
      }
      case 'platform.login': return ad().login();
      case 'find.begin': { const a = ad(); m.throttle.beginFind(a.acct, p.sessionId); await a.ensureSession(); return { accountId: a.account.id, nickname: a.account.nickname, risk: a.risk.status(), stats: m.throttle.stats(a.acct) }; }
      case 'find.end': { const a = ad(); m.throttle.endFind(a.acct, p.sessionId); return { ok: true }; }
      case 'platform.search': return ad().search(p.keyword);
      case 'platform.sort': return ad().sort(p.mode);
      case 'platform.filterTime': return ad().filterTime(p.range);
      case 'platform.filterDuration': return ad().filterDuration(p.range);
      case 'platform.nextPage': return ad().nextPage();
      case 'platform.openDetail': return ad().openDetail(p.id);
      case 'platform.readComments': return ad().readComments(p.id);
      // 只下载 + 上传原视频和封面（不切镜头、不调 AI）：确认要求页存一份，开工时直接复用（2026-12-09 19:19 更正）
      case 'media.download': {
        const a = ad();
        const dir = join(this.workDir, `dl_${p.item.platform || 'douyin'}_${p.item.id}_${Date.now()}`);
        try {
          progress({ text: '正在存原视频' });
          // 走查 / e2e 用的开关：模拟下载失败，验证 09b 兜底与开工时回退客户端下载
          if (process.env.MOCK_DOWNLOAD_FAIL === '1') throw Object.assign(new Error('下载失败（模拟）'), { code: 'PROVIDER_ERROR' });
          const dl = await a.download(p.item, join(dir, 'source.mp4'));
          const key = `${p.prefix}/source.mp4`;
          await this.upload(key, readFileSync(dl.file));
          let coverKey = null;
          const coverUrl = dl.item?.cover || p.item?.cover;
          if (coverUrl) {
            try {
              const r = await this.fetchImpl(coverUrl, { headers: { referer: 'https://www.douyin.com/' } });
              if (r.ok) { await this.upload(`${p.prefix}/cover.jpg`, Buffer.from(await r.arrayBuffer())); coverKey = `${p.prefix}/cover.jpg`; }
            } catch (_) {}
          }
          return { key, coverKey, item: dl.item, bytes: dl.bytes };
        } finally { try { rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
      }
      case 'media.downloadAndPrep': {
        const a = ad();
        const dir = join(this.workDir, `${p.item.platform || 'douyin'}_${p.item.id}_${Date.now()}`);
        try {
          progress({ text: '下载对标视频（用你已登录的抖音会话）' });
          const keep = setInterval(() => progress({ text: '处理中…' }), 30000);
          try {
            const dl = await a.download(p.item, join(dir, 'source.mp4'));
            const prep = await prepVideo(dl.file, { workDir: dir, segment: p.segment, onProgress: (x) => progress(x) });
            const manifest = await uploadPrep(prep, { source: dl.file, prefix: p.prefix, upload: (key, buf) => this.upload(key, buf), onProgress: (x) => progress(x) });
            return { ...manifest, item: dl.item };
          } finally { clearInterval(keep); }
        } finally { try { rmSync(dir, { recursive: true, force: true }); } catch (_) {} }
      }
      default: throw Object.assign(new Error(`客户端不支持的命令：${cmd.type}`), { code: 'BAD_INPUT' });
    }
  }

  async upload(key, buf) {
    const { urls } = await this.api('/api/agent/upload-urls', { method: 'POST', body: { keys: [key] } });
    for (let i = 0; i < 3; i++) {
      try {
        const r = await this.fetchImpl(urls[key], { method: 'PUT', body: buf, headers: { 'Content-Type': 'application/octet-stream' } });
        if (r.ok) return;
        throw new Error(`HTTP ${r.status}`);
      } catch (e) { if (i === 2) throw new Error(`上传失败：${e.message}`); await sleep(2000 * (i + 1)); }
    }
  }

  /**
   * 验证映射：把浏览器里的验证区域实时推到前端弹窗，并把用户在弹窗里的操作回放到页面。
   * 返回 true 表示验证已通过。
   */
  async interact({ kind, page, clip, isResolved, platform, accountId }) {
    this.log(kind === 'login' ? '抖音需要扫码登录，已在前端弹出二维码' : '抖音弹出了安全验证，已在前端弹出验证窗口');
    let it;
    try { it = await this.api('/api/agent/interactions', { method: 'POST', body: { kind, platform, platformAccountId: accountId, clip: clip ? { w: clip.width, h: clip.height } : null } }); }
    catch (e) { this.log(`无法创建验证弹窗：${e.message}`); return false; }
    const id = it.id;
    let done = false;
    const deadline = Date.now() + 10 * 60e3;
    // 画面推流（约 3 fps）
    const frames = (async () => {
      while (!done) {
        try {
          const img = await page.screenshot({ type: 'jpeg', quality: 70, ...(clip ? { clip } : {}) });
          await this.api(`/api/agent/interactions/${id}/frame`, { method: 'POST', body: img, raw: true, timeoutMs: 8000 });
        } catch (_) {}
        await sleep(330);
      }
    })();
    // 输入回放（长轮询）
    const inputs = (async () => {
      while (!done) {
        try {
          const r = await this.api(`/api/agent/interactions/${id}/input?wait=20`, { timeoutMs: 30000 });
          if (r.cancelled) { done = true; break; }
          for (const ev of r.events || []) {
            const box = clip || { x: 0, y: 0, width: 1280, height: 800 };
            const x = box.x + ev.x * box.width, y = box.y + ev.y * box.height;
            if (ev.type === 'down') { await page.mouse.move(x, y); await page.mouse.down(); }
            else if (ev.type === 'move') await page.mouse.move(x, y);
            else if (ev.type === 'up') { await page.mouse.move(x, y); await page.mouse.up(); }
            else if (ev.type === 'click') { await page.mouse.move(x, y); await page.mouse.down(); await sleep(60); await page.mouse.up(); }
          }
        } catch (_) { await sleep(1000); }
      }
    })();
    let ok = false;
    while (!done && Date.now() < deadline) {
      await sleep(1000);
      try { if (await isResolved()) { ok = true; break; } } catch (_) {}
    }
    done = true;
    await this.api(`/api/agent/interactions/${id}/resolve`, { method: 'POST', body: { ok } }).catch(() => {});
    await Promise.race([Promise.all([frames, inputs]), sleep(2000)]);
    this.log(ok ? '验证通过，继续执行' : '验证没有完成');
    return ok;
  }
}
