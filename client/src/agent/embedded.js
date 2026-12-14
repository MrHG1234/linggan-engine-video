// 服务端内嵌 mock 客户端（EMBEDDED_MOCK_CLIENT=1）：用 mock 浏览器跑真实的抖音适配器 + 拟人 + 节流 + 风控，
// 让没有 Electron / 抖音账号的环境也能端到端跑通。
import { join } from 'node:path';
import { Agent } from './agent.js';
import { PlatformManager } from '../adapters/manager.js';
import { makeFakeChromium } from '../adapters/mock/fake-browser.js';
import { synthVideo } from '@lj/media';

export async function startEmbeddedMockClient({ serverUrl, token, dataDir, log = () => {}, captchaAfterSearches = Number(process.env.MOCK_CAPTCHA_AFTER || 0), captchaAt = String(process.env.MOCK_CAPTCHA_AT || '').split(',').map(Number).filter(Boolean), timeScale = Number(process.env.MOCK_TIME_SCALE || 0.02) }) {
  const chromium = makeFakeChromium({ timeScale, captchaAfterSearches, captchaAt, videoDir: join(dataDir, 'mock-douyin-videos'), synthVideo });
  const manager = new PlatformManager({
    dataDir: join(dataDir, 'mock-client'), chromium, log,
    throttleLimits: { minGapMs: 150, maxGapMs: 400, actionsPerMin: 120, searchesPerHour: 200, findsPerDay: 500 },
    humanOpts: { cursorFactory: () => { throw new Error('mock'); } }, netTimeoutMs: 1500,
  });
  if (!manager.list('douyin').length) { manager.addAccount('douyin', '演示抖音号 A'); manager.addAccount('douyin', '演示抖音号 B'); }
  const agent = new Agent({ serverUrl, token, deviceId: 'embedded-mock', name: '内置模拟客户端', manager, log, workDir: join(dataDir, 'mock-client', 'work') });
  await agent.start();
  return { agent, manager, chromium };
}
