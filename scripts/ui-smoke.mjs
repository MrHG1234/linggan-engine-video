#!/usr/bin/env node
// 界面巡检：登录后逐页打开（含项目工作台 6 个步骤），收集运行时报错并截图；同时检查页面上看得到的文字没有实现细节用词。
// 用法：E2E_KEEP=/tmp/lj-keep.json node scripts/e2e-mock.mjs &  然后  node scripts/ui-smoke.mjs /tmp/lj-keep.json [截图目录]
import { readFileSync, mkdirSync } from 'node:fs';
import { chromium } from 'playwright';
const info = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const shots = process.argv[3] || '/tmp/lj-ui';
mkdirSync(shots, { recursive: true });
const BANNED = /Seedance|Kling|可灵|火山|方舟|通义|Qwen|豆包|打码|权益包|人像库|令牌|token|API|模型|成本|复刻|去重|候选|质检|自检|AIGC|拆解|关键词|搜索词|报价|预估|阈值|及格|定妆图|\d+\s*分(?![钟段])|undefined|NaN|\[object Object\]/;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => { if (m.type() === 'error' && !/401/.test(m.text())) errors.push(`console: ${m.text()}`); }); // 登录前的 /api/me 401 是预期的
await page.goto(info.base + '/');
await page.waitForSelector('.login-in, input[type=text], input[name=login]', { timeout: 20000 });
// 01 屏的账号 / 密码框（类名 login-in）；老页面用 input 兜底
const loginSel = (await page.$('.login-in')) ? '.login-in >> nth=0' : 'input[type=text], input[name=login] >> nth=0';
await page.fill(loginSel, info.login);
await page.fill('input[type=password]', info.password);
if (await page.$('.login-btn')) await page.click('.login-btn'); else await page.keyboard.press('Enter');
await page.waitForTimeout(1500);
const routes = ['/', '/find', '/works', `/works/${info.projectId}`, ...(info.searchProjectId ? [`/works/${info.searchProjectId}`] : []), ...(info.makingId ? [`/works/${info.makingId}`] : []), ...(info.readyId ? [`/works/${info.readyId}`] : []), '/people', '/products', '/materials', '/industry', '/credits', '/devices'];
let bad = 0;
for (const r of routes) {
  await page.goto(info.base + r);
  await page.waitForTimeout(1200);
  const text = await page.evaluate(() => document.body.innerText);
  const m = text.match(BANNED);
  const name = r.replace(/\W+/g, '_') || 'home';
  await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });
  if (m) { bad++; console.log(`✗ ${r} 页面上出现「${m[0]}」：…${text.slice(Math.max(0, m.index - 40), m.index + 40).replace(/\n/g, ' ')}…`); }
  else console.log(`✓ ${r}（${text.length} 字）`);
}
// @ 选择器：在首页补充框里打 @，浮层出现，选一个产品后变成小标签
await page.goto(info.base + '/');
await page.waitForTimeout(800);
await page.click('.composer-input');
await page.keyboard.type('想要温柔一点 @');
await page.waitForTimeout(600);
/** B0 起 @ 弹层改成两栏（.atpop / .ati），老类名保留兜底 */
const pop = (await page.$('.atpop')) || (await page.$('.mention-pop'));
const item = pop && ((await page.$('.ati')) || (await page.$('.mention-item')));
if (item) { await item.click(); await page.waitForTimeout(300); }
const chips = await page.$$eval('.composer-input .mention', (els) => els.length);
await page.screenshot({ path: `${shots}/mention.png` });
if (!pop || !chips) { bad++; console.log(`✗ @ 选择器：浮层${pop ? '有' : '没出来'}，小标签 ${chips} 个`); } else console.log('✓ @ 选择器：浮层出现，选中后变成小标签');
// 24 胶囊小卡：打开后按 Esc 要关掉（第三轮）
await page.goto(info.base + '/works');
await page.waitForTimeout(1200);
const cap = await page.$('.cap.run, .cap.find, .cap.done, .cap.paused');
if (cap) {
  await cap.click();
  await page.waitForTimeout(300);
  const opened = !!(await page.$('.cap-pop'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  const closed = !(await page.$('.cap-pop'));
  if (!opened || !closed) { bad++; console.log('✗ 胶囊小卡：Esc 没关掉'); }
  else console.log('✓ 胶囊小卡：打开后 Esc 能关');
} else console.log('· 胶囊小卡：当前没有任务胶囊，跳过');
for (const e of errors) console.log('✗', e);
await browser.close();
process.exit(bad || errors.length ? 1 : 0);
