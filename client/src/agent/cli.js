#!/usr/bin/env node
// 命令行运行本机代理（无 Electron）：node client/src/agent/cli.js --server http://127.0.0.1:8790 --token <配对令牌> [--mock]
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Agent } from './agent.js';
import { PlatformManager } from '../adapters/manager.js';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const serverUrl = arg('server', process.env.SERVER_URL || 'http://127.0.0.1:8790');
const token = arg('token', process.env.LJ_AGENT_TOKEN);
if (!token) { console.error('缺少 --token（在网页「账号与设备」里生成配对令牌）'); process.exit(1); }
const dataDir = arg('data', join(homedir(), '.lingjing-video-client'));
let chromium = null;
if (process.argv.includes('--mock')) {
  const { makeFakeChromium } = await import('../adapters/mock/fake-browser.js');
  const { synthVideo } = await import('@lj/media');
  chromium = makeFakeChromium({ timeScale: 0.05, synthVideo });
}
const manager = new PlatformManager({ dataDir, chromium, log: (m) => console.log(new Date().toLocaleTimeString(), m), headless: process.argv.includes('--headless') });
const agent = new Agent({ serverUrl, token, deviceId: `cli-${process.env.USER || 'user'}`, manager, log: (m) => console.log(new Date().toLocaleTimeString(), m) });
await agent.start();
process.on('SIGINT', async () => { agent.stop(); await manager.closeAll(); process.exit(0); });
