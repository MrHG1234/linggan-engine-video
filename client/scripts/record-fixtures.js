#!/usr/bin/env node
// Mac 实测用：用真实 Chrome + 你自己的抖音账号录制接口样本（搜索/详情/评论），存到 client/test/fixtures/douyin/recorded/。
// 用法：node client/scripts/record-fixtures.js "和田玉手镯"
// 全程有头浏览器、拟人操作、节流照常生效；遇到验证码请在弹出的浏览器窗口里手动完成（脚本会等你）。
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { PlatformManager } from '../src/adapters/manager.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '..', 'test', 'fixtures', 'douyin', 'recorded');
mkdirSync(out, { recursive: true });
const kw = process.argv[2] || '和田玉手镯';
const manager = new PlatformManager({ dataDir: join(homedir(), '.lingjing-video-client'), log: (m) => console.log(m),
  interact: async ({ kind, isResolved }) => { console.log(kind === 'login' ? '请在浏览器窗口里扫码登录抖音…' : '请在浏览器窗口里完成验证…'); for (let i = 0; i < 600; i++) { if (await isResolved()) return true; await new Promise((r) => setTimeout(r, 1000)); } return false; } });
const ad = manager.adapter('douyin');
await ad.ensureSession();
ad.page.on('response', async (resp) => {
  const u = resp.url();
  const name = /search\/(item|single)|general\/search/.test(u) ? 'search' : /aweme\/detail/.test(u) ? 'detail' : /comment\/list/.test(u) ? 'comments' : null;
  if (!name) return;
  try { writeFileSync(join(out, `${name}_${Date.now()}.json`), JSON.stringify(await resp.json(), null, 1)); console.log('已录制', name); } catch (_) {}
});
await ad.login();
const r = await ad.search(kw);
console.log(`搜到 ${r.items.length} 条视频（过滤图文 ${r.filteredImagePosts} 条）`);
if (r.items[0]) { await ad.openDetail(r.items[0].id); await ad.readComments(r.items[0].id); }
console.log('录制完成：', out);
await manager.closeAll();
