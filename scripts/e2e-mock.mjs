#!/usr/bin/env node
// 端到端 mock（补充说明 2 的最小闭环）：选行业 → 一键做爆款（@产品 @人物）→ 找爆款（找到一条显示一条）→ 用这条做
// → 确认短页（确认前 0 任务 0 扣费，可换一条）→ 就按这个做（看原视频 → 文案 → 配音 → 一段一段做）
// → 边做边改 / 暂停 → 合成成片 → 我的作品 → 批量做。
// 不配任何密钥，从注册到导出成片完整跑一遍（真实 HTTP、真实任务队列、真实 ffmpeg、内嵌 mock 客户端 + mock 浏览器）。
// 用法：node scripts/e2e-mock.mjs        （会在临时目录启动一个独立服务端）
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const dataDir = mkdtempSync(join(tmpdir(), 'lj-e2e-'));
const port = 18000 + Math.floor(Math.random() * 1000);
Object.assign(process.env, { PROVIDER_MODE: 'mock', DATA_DIR: dataDir, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`, EMBEDDED_MOCK_CLIENT: '1', LJ_SKIP_DOTENV: '1', MOCK_VIDEO_LATENCY_MS: '300', SEGMENT_MIN_SEC: '4', MOCK_CAPTCHA_AFTER: process.env.MOCK_CAPTCHA_AFTER || '2', MOCK_VIDEO_FAIL_FIRST: '1', MOCK_CAPTCHA_AT: '6,9,12,15,18,21,24,27,30',
  // P0-3 默认每段好了自动合成；本端到端主流程刻意验证「手动点合成成片 + 合成中改文案被拦 + 只合成一次」，这里显式关掉自动合成（自动合成由单元测试覆盖）
  AUTO_FINALIZE: '0' });
const { createApp } = await import('../server/src/app.js');
const { synthImage, synthVideo, synthSpeech, readMetadata, probe } = await import('@lj/media');
let app = await createApp({}, { logger: false });
// 主流程按「一段接一段」测（余额不足断点、给还没开始的段提要求、全部暂停都依赖这个顺序）；
// 「各段同时提交」在 ⑥c 口播那一节单独打开验证（2026-12-18）
app.ctx.cfg.video.parallel = false;
// 主流程验「配音 + 对口型」这条老路（人不出镜的旁白视频还走它）；AI 改写也让人物开口说（D95）在 ⑥c 口播那一节和单元测试里验
app.ctx.cfg.video.speechAi = false;
await app.listen({ port, host: '127.0.0.1' });
app.ctx.services.listenPort = port;
const base = `http://127.0.0.1:${port}`;
let cookie = '';
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s]`, ...a);
async function api(path, { method = 'GET', body, form } = {}) {
  const r = await fetch(base + path, { method, headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) }, body: form || (body ? JSON.stringify(body) : undefined) });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const t = await r.text(); const d = t ? JSON.parse(t) : null;
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${d?.error?.message}`);
  return d;
}
async function until(desc, fn, ms = 240000) {
  const s = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - s > ms) throw new Error(`超时：${desc}`);
    await new Promise((r) => setTimeout(r, 400));
  }
}
const proj = async (id) => (await api(`/api/projects/${id}`)).project;
const failed = (p) => p.jobs.find((j) => j.status === 'failed' && !j.parentId);
// 界面用词铁律（补充说明 2 §0.2）：客户能拿到的 JSON 里不得出现这些词
const BANNED = /Seedance|Seedream|Kling|可灵|火山|方舟|\bArk\b|通义|Qwen|豆包|Paraformer|MediaKit|PrivacyInformation|打码|权益包|人像库|令牌|\btoken\b|\bAPI\b|模型|asset:\/\/|成本|cost_?[yY]uan|去重|复刻|拆解|关键词|搜索词|质检|自检|阈值|及格|报价|定妆图|小样|高清|"score"|\d+\s*分[^钟段]/;
const assertClean = (obj, where) => { const t = JSON.stringify(obj); const m = t.match(BANNED); if (m) throw new Error(`${where} 出现了不该给客户看的词「${m[0]}」：…${t.slice(Math.max(0, m.index - 60), m.index + 60)}…`); };
// 界面步骤（浏览器）：需要先 build 过 web/dist；没 build 时明确跳过并在最后提示
const HAS_UI = existsSync(new URL('../web/dist/index.html', import.meta.url));
const uiFails = [];
let browser = null;
async function uiPage() {
  // 没装 Playwright 自带浏览器的机器（如 Windows 本机）：E2E_BROWSER_CHANNEL=msedge / chrome 用系统浏览器
  if (!browser) browser = await (await import('playwright')).chromium.launch(process.env.E2E_BROWSER_CHANNEL ? { channel: process.env.E2E_BROWSER_CHANNEL } : {});
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const [name, value] = cookie.split('=');
  await ctx.addCookies([{ name, value, url: base }]);
  return ctx.newPage();
}
async function uiStep(name, fn) {
  if (!HAS_UI) { log(`⚠ 跳过界面步骤（web/dist 没 build）：${name}`); return; }
  let page;
  try { page = await uiPage(); await fn(page); log(`界面：${name} ✓`); }
  catch (e) { uiFails.push(`${name}：${e.message.split('\n')[0]}`); log(`✗ 界面：${name}：${e.message.split('\n')[0]}`); }
  finally { await page?.context().close().catch(() => {}); }
}
const jobsOf = (pid, type) => app.ctx.db.all('SELECT * FROM jobs WHERE project_id=? AND type=? ORDER BY created_at', pid, type);
let exit = 0;
try {
  await api('/api/auth/register', { method: 'POST', body: { login: 'e2e@example.com', password: 'e2e-password', name: '测试商家' } });
  await until('内嵌客户端上线', async () => (await api('/api/client')).online);
  const accId = app.ctx.db.get('SELECT id FROM accounts WHERE email=?', 'e2e@example.com').id;
  if ((await api('/api/me')).account.onboarded) throw new Error('新账号不该已选行业');
  let refusedNoIndustry = false;
  try { await api('/api/works', { method: 'POST', body: { brief: '' } }); } catch { refusedNoIndustry = true; }
  if (!refusedNoIndustry) throw new Error('没选行业也能开始');
  await api('/api/me/onboarding', { method: 'POST', body: { industries: ['珠宝玉石'], about: '卖和田玉手镯，30-45 岁女性' } });
  log('注册 → 选行业 ✓');
  if (app.ctx.db.get('SELECT COUNT(*) n FROM jobs WHERE account_id=? AND type IN (?,?)', accId, 'plan_keywords', 'find_benchmarks').n) throw new Error('没点主按钮就开始找了');

  // 我的产品 + 我的人物
  const imgDir = join(dataDir, 'imgs');
  const files = [await synthImage(join(imgDir, 'p1.jpg'), { color: 'white', shape: 'ring', text: '产品正面' }), await synthImage(join(imgDir, 'p2.jpg'), { color: 'beige', shape: 'ring', text: '产品侧面' }), await synthImage(join(imgDir, 'u1.jpg'), { color: 'lightblue', shape: 'face', text: '人物' })];
  const up = async (file, kind) => { const fd = new FormData(); fd.append('rights', 'true'); fd.append('kind', kind); fd.append('file', new Blob([readFileSync(file)], { type: 'image/jpeg' }), file.split('/').pop()); return (await api('/api/assets', { method: 'POST', form: fd })).assets[0]; };
  const pa = [await up(files[0], 'product'), await up(files[1], 'product')];
  const product = (await api('/api/products', { method: 'POST', body: { name: '和田玉手镯', sellingPoint: '白玉温润细腻', immutable: '羊脂白、无刻字', assetIds: pa.map((a) => a.id) } })).product;
  const person = await up(files[2], 'person');
  const portrait = (await api('/api/portraits', { method: 'POST', body: { kind: 'virtual', name: '小雅', assetIds: [person.id], aigcDeclared: true } })).portrait;
  await until('人物可用', async () => (await api('/api/portraits')).portraits.find((x) => x.id === portrait.id)?.status === 'active');
  // 14 屏 ②：真人本人认证要有扫码入口（二维码 = verifyUrl），扫完 10 秒内变「已认证」；没通过要看得到原因、能重新认证
  {
    const real = (await api('/api/portraits', { method: 'POST', body: { kind: 'real', name: '阿珍', signerName: '阿珍', assetIds: [person.id], consent: true, verify: false } })).portrait;
    const ptr = async () => (await api('/api/portraits')).portraits.find((x) => x.id === real.id);
    await uiStep('设置·人物「发起认证」弹出二维码，扫完变已认证', async (page) => {
      await page.goto(`${base}/settings/people`);
      const row = page.locator('.people2-row', { hasText: '阿珍' });
      await row.getByRole('button', { name: /发起认证/ }).click();
      await page.getByText('给阿珍做本人认证').waitFor({ timeout: 8000 });
      const url = await until('verifyUrl 出来', async () => (await ptr())?.verifyUrl, 15000);
      const qr = page.locator('.qr[data-text]');
      await qr.waitFor({ timeout: 8000 });
      const shown = await until('二维码换成 verifyUrl', async () => (await qr.getAttribute('data-text')) === url && url, 8000).catch(() => null);
      if (shown !== url) throw new Error(`二维码内容 ${await qr.getAttribute('data-text')} ≠ ${url}`);
      if ((await page.locator('a', { hasText: '在这台电脑上打开' }).getAttribute('href')) !== url) throw new Error('「在这台电脑上打开」链接不对');
      await fetch(url);
      const t = Date.now();
      await row.getByText('已认证').waitFor({ timeout: 10000 });
      log(`  扫码后 ${((Date.now() - t) / 1000).toFixed(1)} 秒变成已认证`);
    });
    await uiStep('素材库人物卡：没通过显示原因，「重新认证」重新排任务', async (page) => {
      if ((await ptr())?.status !== 'active') await until('阿珍认证完成', async () => (await ptr())?.status === 'active', 20000);
      app.ctx.db.run("UPDATE portraits SET status='failed', error=? WHERE id=?", '认证没通过，可以重新认证，或先不认证直接用', real.id);
      await page.goto(`${base}/library?tab=person`);
      const card = page.locator('.lib-card', { hasText: '阿珍' });
      await card.getByText('没通过', { exact: true }).waitFor({ timeout: 8000 });
      await card.getByText('认证没通过，可以重新认证，或先不认证直接用').waitFor({ timeout: 3000 });
      const n0 = app.ctx.db.get("SELECT COUNT(*) n FROM jobs WHERE type='portrait' AND json_extract(payload,'$.portraitId')=?", real.id).n;
      await card.getByRole('button', { name: '重新认证' }).click();
      await until('重新排了认证任务', async () => app.ctx.db.get("SELECT COUNT(*) n FROM jobs WHERE type='portrait' AND json_extract(payload,'$.portraitId')=?", real.id).n > n0, 8000);
      await page.getByText('给阿珍做本人认证').waitFor({ timeout: 8000 });
      // 收尾：让这次认证通过，别留一个一直轮询的任务
      const url = await until('新的 verifyUrl', async () => { const x = await ptr(); return x?.status === 'liveness_pending' && x.verifyUrl; }, 15000);
      await fetch(url);
      await until('重新认证通过', async () => (await ptr())?.status === 'active', 20000);
    });
  }
  // 自拍视频（选填）+ 声音样本（选填，声音复刻按次扣费）
  const vfile = await synthVideo(join(imgDir, 'selfie.mp4'), { scenes: [{ dur: 10, color: 'pink', face: true, text: '自拍' }], width: 540, height: 960 });
  const sfile = join(imgDir, 'voice.wav'); await synthSpeech(sfile, { text: '大家好我是小雅今天给大家分享一款很温润的手镯' });
  const upf = async (file, kind, type, extra = {}) => { const fd = new FormData(); fd.append('rights', 'true'); fd.append('kind', kind); for (const [k, v] of Object.entries(extra)) fd.append(k, v); fd.append('file', new Blob([readFileSync(file)], { type }), file.split('/').pop()); return api('/api/assets', { method: 'POST', form: fd }); };
  const sv = await upf(vfile, 'selfie', 'video/mp4');
  let voiceRefused = false; try { await upf(sfile, 'voice', 'audio/wav'); } catch { voiceRefused = true; }
  if (!voiceRefused) throw new Error('声音没勾「本人声音」也能传');
  const vo = await upf(sfile, 'voice', 'audio/wav', { voiceRights: 'true' });
  if (!Object.values(sv.tips).flat().some((t) => /15~30 秒/.test(t)) || !Object.values(vo.tips).flat().length) throw new Error('素材不合格时应有软提醒');
  await api(`/api/portraits/${portrait.id}`, { method: 'PATCH', body: { videoAssetId: sv.assets[0].id, voiceAssetId: vo.assets[0].id } });
  await until('声音复刻', async () => (await api('/api/portraits')).portraits.find((x) => x.id === portrait.id)?.voiceStatus === 'ready');
  if (!(await api('/api/mentions')).voices.some((v) => v.id === `clone:${portrait.id}`)) throw new Error('@ 声音里没有复刻好的声音');
  const perYuan = app.ctx.cfg.billing.creditPerYuan; // 1 元 = 100 积分
  const voiceCredits = Math.ceil(5 * perYuan * 2);
  if (!(await api('/api/me/credits')).ledger.some((l) => l.reason === '声音定制' && l.delta === -voiceCredits)) throw new Error(`声音复刻没按成本×2 扣（5 元 → ${voiceCredits} 积分）`);
  log(`自拍视频 + 声音样本（软提醒、本人声音授权）→ 声音复刻好了，@ 声音能选，按次扣 ${voiceCredits} 积分 ✓`);
  const m = await api('/api/mentions?q=手镯');
  if (!m.products.some((x) => x.id === product.id)) throw new Error('@ 搜不到产品');
  log('我的产品 / 我的人物 / @ 搜索 ✓');

  // ① 一键做爆款（@产品 @人物）
  const brief = `想要温柔一点的感觉 @[和田玉手镯](product:${product.id}) @[小雅](person:${portrait.id})`;
  let p = (await api('/api/works', { method: 'POST', body: { brief } })).project;
  let solved = 0, firstSeenAt = null;
  const solver = setInterval(async () => {
    try {
      const { interactions } = await api('/api/interactions');
      for (const it of interactions) {
        const fr = await fetch(`${base}/api/interactions/${it.id}/frame`, { headers: { cookie } });
        if (fr.status !== 200) continue;
        await api(`/api/interactions/${it.id}/input`, { method: 'POST', body: { events: [{ type: 'down', x: 0.1, y: 0.5 }, { type: 'move', x: 0.5, y: 0.5 }, { type: 'move', x: 0.9, y: 0.52 }, { type: 'up', x: 0.9, y: 0.52 }] } });
        solved++;
      }
    } catch (_) {}
  }, 700);
  p = await until('找爆款', async () => {
    const x = await proj(p.id); if (failed(x)) throw new Error(failed(x).error);
    if (!firstSeenAt && x.benchmarks.length && x.findProgress?.status !== 'done') firstSeenAt = x.benchmarks.length;
    return x.findProgress?.status === 'done' && x.benchmarks.length && x;
  });
  clearInterval(solver);
  log(`找到 ${p.benchmarks.length} 条（过程中先出了 ${firstSeenAt || 0} 条，验证 ${solved} 次）：${p.benchmarks.map((b) => `${b.label}/${b.item.durationSec}s`).join(' ')} — ${p.findProgress.text}`);
  if (!firstSeenAt) throw new Error('没有做到找到一条先显示一条');
  if (p.benchmarks.length > 5 || p.benchmarks.some((b) => !['好上手', '稍复杂'].includes(b.label))) throw new Error('对标结果不对');
  if (p.state !== 'choosing') throw new Error(`状态应为等你选爆款，实际 ${p.state}`);

  // ② 用这条做 → 先到确认短页：确认之前不排任何任务、不扣一分钱；换一条能退回列表
  const bid = p.benchmarks[0].id;
  const balBeforeUse = (await api('/api/me/credits')).balance;
  p = (await api(`/api/projects/${p.id}/use`, { method: 'POST', body: { benchmarkId: bid } })).project;
  if (p.state !== 'ready') throw new Error(`用这条做之后应停在确认页，实际 ${p.state}`);
  await new Promise((r) => setTimeout(r, 2000));
  p = await proj(p.id);
  const early = ['analyze_benchmark', 'lookbook', 'write_script', 'render'].map((t) => jobsOf(p.id, t).length);
  if (early.some((n) => n > 0)) throw new Error(`确认前就排了任务：analyze_benchmark/lookbook/write_script/render = ${early.join('/')}`);
  const balAfterUse = (await api('/api/me/credits')).balance;
  if (balAfterUse !== balBeforeUse) throw new Error(`确认前就扣费了：${balBeforeUse} → ${balAfterUse}`);
  log('用这条做 → 停在确认页；确认前 0 任务 0 扣费 ✓');
  // 09 详情页不下载（2026-12-09 19:19 更正）；进入 09b 才下载，且幂等、不扣积分
  if (jobsOf(p.id, 'fetch_source').length) throw new Error('打开对标详情就不该下载原视频');
  if ((p.benchmarks.find((b) => b.id === bid)?.saved?.status || 'none') !== 'none') throw new Error('详情页不该已经有原视频');
  const balBeforeFetch = (await api('/api/me/credits')).balance;
  await api(`/api/projects/${p.id}/benchmarks/${bid}/fetch-source`, { method: 'POST' });
  await api(`/api/projects/${p.id}/benchmarks/${bid}/fetch-source`, { method: 'POST' });
  await until('进入确认页后原视频存好', async () => (await proj(p.id)).benchmarks.find((b) => b.id === bid)?.saved?.status === 'ready', 120000);
  if ((await api('/api/me/credits')).balance !== balBeforeFetch) throw new Error('存原视频不该扣积分');
  if (jobsOf(p.id, 'fetch_source').length !== 1) throw new Error(`存原视频应只排一次，实际 ${jobsOf(p.id, 'fetch_source').length} 次`);
  const savedUrl = (await proj(p.id)).benchmarks.find((b) => b.id === bid).saved.url;
  if (!savedUrl) throw new Error('存好的原视频没有地址');
  log('打开详情不下载 → 进 09b 才下载（幂等、不扣积分）✓');
  p = (await api(`/api/projects/${p.id}/unuse`, { method: 'POST' })).project;
  if (p.state !== 'choosing') throw new Error(`换一条之后应回到选爆款，实际 ${p.state}`);
  if (p.selectedBenchmarkId) throw new Error('换一条之后不该还记着选中的那条');
  p = (await api(`/api/projects/${p.id}/use`, { method: 'POST', body: { benchmarkId: bid } })).project;
  if (p.state !== 'ready' || p.selectedBenchmarkId !== bid) throw new Error('换一条后重新选同一条没回到确认页');
  log('换一条 → 回到列表 → 再选同一条，又回到确认页 ✓');
  // 确认页把小标签删掉 → 作品上真的去掉（产品 / 人物 / 跟着人物的声音）；补回来又回来
  const noProd = p.briefRaw.replace(/@\[[^\]]*\]\(product:[^)]*\)/g, '').replace(/\s+/g, ' ').trim();
  const pNoProd = (await api(`/api/projects/${p.id}/brief`, { method: 'PUT', body: { brief: noProd } })).project;
  if (pNoProd.product?.productId) throw new Error('确认页删掉 @产品之后作品还留着产品');
  p = (await api(`/api/projects/${p.id}/brief`, { method: 'PUT', body: { brief } })).project;
  if (p.product?.productId !== product.id) throw new Error('把 @产品 补回来之后作品上没有产品');
  log('确认页删掉 @产品 → 真的去掉；补回来 → 又回来 ✓');

  // ②b 找爆款进行中就点「用这条做」：直接进确认页、找爆款停下、不排任务、不扣费（R9-6 H1）
  const q0 = (await api('/api/works', { method: 'POST', body: { brief } })).project;
  const solverB = setInterval(async () => {
    try {
      for (const it of (await api('/api/interactions')).interactions) {
        const fr = await fetch(`${base}/api/interactions/${it.id}/frame`, { headers: { cookie } });
        if (fr.status !== 200) continue;
        await api(`/api/interactions/${it.id}/input`, { method: 'POST', body: { events: [{ type: 'down', x: 0.1, y: 0.5 }, { type: 'move', x: 0.5, y: 0.5 }, { type: 'move', x: 0.9, y: 0.52 }, { type: 'up', x: 0.9, y: 0.52 }] } });
      }
    } catch (_) {}
  }, 700);
  await until('找爆款真的跑起来', async () => (await proj(q0.id)).findProgress?.status === 'running', 60000);
  // 模拟「找到一条先显示一条」：不等 mock 的搜索节奏，直接落一行 found（H1 测的是「进行中也能选」，不是节奏）
  const midItemId = `mid_${Date.now()}`;
  app.ctx.db.run("INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,'found',?)",
    `bm_${midItemId}`, q0.id, accId, 'douyin', midItemId, { id: midItemId, title: '找爆款进行中先出的那条', durationSec: 20, stats: { likes: 1000 }, cover: null, url: '' }, 1, '', { swap: 0.8 }, Date.now());
  const bmMid = app.ctx.db.get("SELECT id FROM benchmarks WHERE project_id=? AND status='found'", q0.id).id;
  const countMakeRows = (list) => list.filter((l) => l.kind === 'charge' && /看原视频|段/.test(l.reason || '')).length;
  const ledBefore = countMakeRows((await api('/api/me/credits')).ledger);
  let pb = (await api(`/api/projects/${q0.id}/use`, { method: 'POST', body: { benchmarkId: bmMid } })).project;
  if (pb.state !== 'ready') throw new Error(`找爆款中点「用这条做」应停在确认页，实际 ${pb.state}`);
  await new Promise((r) => setTimeout(r, 3000));
  const busyFind = jobsOf(q0.id, 'plan_keywords').concat(jobsOf(q0.id, 'find_benchmarks')).filter((j) => ['queued', 'running', 'waiting'].includes(j.status));
  if (busyFind.length) throw new Error(`找爆款没停下：${busyFind.map((j) => `${j.type}:${j.status}`).join(',')}`);
  await new Promise((r) => setTimeout(r, 3000));
  pb = await proj(q0.id);
  if (pb.state !== 'ready') throw new Error(`找爆款任务事后把状态改回去了：${pb.state}`);
  if (app.ctx.db.get("SELECT COUNT(*) n FROM benchmarks WHERE project_id=? AND status='selected'", q0.id).n !== 1) throw new Error('选中的那条没保持 selected');
  const late = ['analyze_benchmark', 'lookbook', 'write_script', 'render'].map((t) => jobsOf(q0.id, t).length);
  if (late.some((n) => n > 0)) throw new Error(`选好之后不该排任务：${late.join('/')}`);
  if (countMakeRows((await api('/api/me/credits')).ledger) !== ledBefore) throw new Error('确认页之前出现了制作扣费');
  log('找爆款进行中点用这条做 → 停在确认页、找爆款已停 ✓');
  pb = (await api(`/api/projects/${q0.id}/unuse`, { method: 'POST' })).project;
  if (pb.state !== 'choosing') throw new Error(`换一条后应回到列表，实际 ${pb.state}`);
  if (pb.findProgress?.status !== 'done') throw new Error(`换一条后进度应收尾成 done，实际 ${pb.findProgress?.status}`);
  if (!pb.benchmarks.length) throw new Error('换一条后列表不该是空的');
  clearInterval(solverB);
  log('换一条 → 回到列表，进度已收尾、能接着挑 ✓');

  // ③ 开始制作：余额不足先停在断点，充值后自动续做；文案 → 配音 → 一段一段做，连续往下做
  const keep = (await api('/api/me/credits')).balance;
  const lowBalance = Math.round(perYuan * 20); // 只够做一两段，很快停在断点
  app.ctx.db.run('UPDATE accounts SET credits=? WHERE id=?', lowBalance, accId);
  await api(`/api/projects/${p.id}/start`, { method: 'POST', body: { brief } });
  await until('确认后马上看原视频', async () => jobsOf(p.id, 'analyze_benchmark').length > 0, 20000);
  log('就按这个做 → 才开始看原视频 ✓');
  const order = [];
  const mark = (k) => { if (!order.includes(k)) { order.push(k); log(`  ${k} 已返回`); } };
  p = await until('余额不足停下', async () => {
    const x = await proj(p.id); const f = failed(x); if (f) throw new Error(`${f.label}：${f.error}`);
    if (x.script) mark('文案'); if (x.script?.voice) mark('配音');
    return x.needCredits && x.status.text === '余额不足，充值后继续' && x.segments.some((s) => s.view.key === 'credits') && x;
  });
  const doneBefore = p.readyCount;
  log(`余额不足：停在断点（已好 ${doneBefore} 段保留），作品显示「${p.status.text}」✓`);
  app.ctx.billing.grant(accId, keep - lowBalance, '测试充值');

  // 制作中：给一个还没开始的段提要求；全部暂停 → 不再提交新的段 → 继续
  p = await until('有段在做', async () => { const x = await proj(p.id); return x.segments.some((s) => s.view.key === 'todo') && !x.needCredits && x; });
  const later = p.segments.filter((s) => s.view.key === 'todo').at(-1);
  await api(`/api/projects/${p.id}/revise`, { method: 'POST', body: { target: 'segment', segmentId: later.id, text: '手镯拿近一点' } });
  if ((await proj(p.id)).segments.find((s) => s.id === later.id).view.text !== '还没开始 · 会按你的要求做') throw new Error('还没开始的段没记下要求');
  await api(`/api/projects/${p.id}/pause`, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 2500));
  const n1 = app.ctx.db.get("SELECT COUNT(*) n FROM candidates WHERE project_id=? AND remote_task_id IS NOT NULL", p.id).n;
  await new Promise((r) => setTimeout(r, 2500));
  const n2 = app.ctx.db.get("SELECT COUNT(*) n FROM candidates WHERE project_id=? AND remote_task_id IS NOT NULL", p.id).n;
  if (n2 !== n1) throw new Error('暂停后还在提交新的段');
  if ((await proj(p.id)).status.text !== '已暂停') throw new Error('暂停状态没显示');
  log('全部暂停：不再提交新的段 ✓');
  await api(`/api/projects/${p.id}/resume`, { method: 'POST' });

  p = await until('每段都做好', async () => {
    const x = await proj(p.id); const f = failed(x); if (f) throw new Error(`${f.label}：${f.error}`);
    if (x.script) mark('文案'); if (x.script?.voice) mark('配音');
    if (x.readyCount) mark(`分段 ${x.readyCount}/${x.segments.length}`);
    // 计数必须与实际一致
    if (x.readyCount !== x.segments.filter((s) => ['done', 'new'].includes(s.view.key)).length) throw new Error('分段状态与计数不一致');
    return x.segments.length && x.readyCount === x.segments.length && !x.jobs.some((j) => ['make', 'render', 'segment_post'].includes(j.type) && ['queued', 'running', 'waiting'].includes(j.status)) && x;
  }, 600000);
  if (order[0] !== '文案' || order[1] !== '配音') throw new Error(`返回顺序不对：${order.join(' → ')}`);
  const laterReq = JSON.parse(app.ctx.db.get('SELECT request FROM candidates WHERE id=?', app.ctx.db.get('SELECT chosen_candidate_id c FROM segments WHERE id=?', later.id).c).request);
  if (!laterReq.prompt.includes('手镯拿近一点')) throw new Error('还没开始的段没按新要求做');
  // 开工时复用确认页存好的原视频：不再让客户端下载一次
  const extraDl = app.ctx.db.get("SELECT COUNT(*) n FROM agent_commands c JOIN jobs j ON j.id=c.job_id WHERE j.project_id=? AND j.type='analyze_benchmark' AND c.type IN ('media.downloadAndPrep','media.download')", p.id).n;
  if (extraDl) throw new Error(`开工时又下载了一次原视频（${extraDl} 条命令）`);
  log(`文案 → 配音 → 分段 ${p.segments.length} 段（每段 ≤5 秒）连续做完 ✓；还没开始的段按新要求做了 ✓；开工复用存好的原视频 ✓`);
  const led = (await api('/api/me/credits')).ledger;
  const refunds = led.filter((l) => l.kind === 'refund');
  if (!refunds.length) throw new Error('上游失败的那一版没有退积分');
  const rc = led.find((l) => l.ref === refunds[0].ref && l.kind === 'charge');
  if (!rc || rc.delta + refunds[0].delta !== 0) throw new Error('退积分没有全额退');
  log(`上游失败的那一版全额退回 ${refunds[0].delta} 积分 ✓`);

  // ④ 边做边改：文案（只重配改动的句子 + 只重做受影响段的嘴型）、配音、某一段、整条
  const voiceCalls = () => app.ctx.db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id=? AND kind='tts'", p.id).n;
  const tts0 = voiceCalls();
  const r1 = await api(`/api/projects/${p.id}/revise`, { method: 'POST', body: { target: 'script', text: '第2句说得更口语一点' } });
  if (r1.changed.length !== 1) throw new Error('文案应只改一句');
  p = await until('改文案后重配', async () => { const x = await proj(p.id); return !x.script.lines.some((l) => l.pendingVoice) && !x.jobs.some((j) => ['voice', 'segment_post'].includes(j.type) && ['queued', 'running'].includes(j.status)) && x.segments.every((s) => !s.voiceStale) && x; });
  if (voiceCalls() - tts0 !== 1) throw new Error(`改一句应只重配一句，实际重配 ${voiceCalls() - tts0} 句`);
  log('说一句改文案：只改 1 句、只重配 1 句、受影响段自动重做嘴型 ✓');
  await api(`/api/projects/${p.id}/script/lines/0`, { method: 'PATCH', body: { text: '手镯怎么挑？三秒教会你', revoice: false } });
  const pend = (await proj(p.id)).script.lines[0].pendingVoice;
  log(`直接改字：第 1 句标「待重配」${pend ? '✓' : '（已瞬间重配完）'}`);
  await until('直接改字后重配', async () => { const x = await proj(p.id); return !x.script.lines.some((l) => l.pendingVoice) && !x.jobs.some((j) => ['voice', 'segment_post'].includes(j.type) && ['queued', 'running'].includes(j.status)) && x; });
  await api(`/api/projects/${p.id}/revise`, { method: 'POST', body: { target: 'voice', text: '语速快一点' } });
  p = await until('改配音', async () => { const x = await proj(p.id); return x.voiceSpeed > 1 && x.script.voice?.speed > 1 && !x.jobs.some((j) => ['voice', 'segment_post'].includes(j.type) && ['queued', 'running'].includes(j.status)) && x; });
  log(`说一句改配音：语速 ${p.voiceSpeed}，用的声音「${p.voiceName}」✓`);
  const seg1 = p.segments[0];
  const nC = seg1.previews.length;
  await api(`/api/projects/${p.id}/revise`, { method: 'POST', body: { target: 'segment', segmentId: seg1.id, text: '人物表情更自然' } });
  p = await until('改某一段', async () => { const x = await proj(p.id); const s = x.segments.find((y) => y.id === seg1.id); if (s.status === 'rendering' && s.view.text !== '按你的要求重做中') throw new Error('重做中状态不对'); return s.status === 'preview_ready' && s.previews.length > nC && x; });
  log('说一句改第 1 段：只重做这一段 ✓');
  const all = await api(`/api/projects/${p.id}/revise`, { method: 'POST', body: { target: 'all', text: '整体色调暖一点' } });
  if (all.askRedo !== p.segments.length) throw new Error('改整条应询问已好的段要不要重做');
  log(`说一句改整条：已好的 ${all.askRedo} 段先问要不要重做 ✓`);

  // ⑤ 合成成片：每段直出 720p、不重跑生成；改一句后立刻合成，成片里那句声音/字幕/嘴型都必须是新的
  let db = app.ctx.db;
  const sbj = JSON.parse(db.get('SELECT storyboard FROM projects WHERE id=?', p.id).storyboard);
  const faceIdx = sbj.segments.findIndex((x) => x.hasFace);
  const faceSeg = p.segments[faceIdx >= 0 ? faceIdx : 0];
  const faceHasFace = sbj.segments[faceIdx >= 0 ? faceIdx : 0]?.hasFace === true;
  const lineIdx = p.script.lines.findIndex((l) => l.text && l.start < faceSeg.end && l.end > faceSeg.start);
  if (lineIdx < 0) throw new Error('没找到这个段覆盖的句子');
  const newText = '这句换个说法，看看嘴型对不对得上';
  const lipCount = (idx) => db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id=? AND kind='lipsync' AND note LIKE ?", p.id, `对口型 段${idx}`).n;
  const lipBefore = lipCount(faceSeg.index + 1);
  // 改完不等：立刻点合成成片（后端要先等配音和对口型跟上）
  await api(`/api/projects/${p.id}/script/lines/${lineIdx}`, { method: 'PATCH', body: { text: newText } });
  const finBefore = db.get("SELECT COUNT(*) n FROM jobs WHERE project_id=? AND type='finalize'", p.id).n;
  await api(`/api/projects/${p.id}/finalize`, { method: 'POST' });
  // 合成中不许再改文案
  let lockedMsg = '';
  try { await api(`/api/projects/${p.id}/script/lines/${lineIdx}`, { method: 'PATCH', body: { text: `${newText}！` } }); } catch (e) { lockedMsg = `${e.status || e.statusCode || ''} ${e.message}`; }
  if (!/409/.test(lockedMsg) || !/合好再改/.test(lockedMsg)) throw new Error(`合成中改文案没被拦成 409「合好再改」：${lockedMsg || '没有报错'}`);
  p = await until('合成成片', async () => { const x = await proj(p.id); const f = failed(x); if (f) throw new Error(`${f.label}：${f.error}`); return x.state === 'done' && x.renders.find((r) => r.status === 'succeeded') && x; }, 600000);
  log(`第 ${faceSeg.index + 1} 段那句文案改完立刻合成 → 合成出片 ✓（合成中改字被拦 ✓）`);

  // a) 每段都是直出的 720p；b) 没有「高清」这一档候选；c) 合成没有重跑视频生成
  const reqs = db.all('SELECT request FROM candidates WHERE project_id=? AND request IS NOT NULL', p.id).map((r) => JSON.parse(r.request));
  if (!reqs.length) throw new Error('没有生成过任何段');
  if (reqs.some((q) => q.resolution !== '720p')) throw new Error(`有段不是 720p：${[...new Set(reqs.map((q) => q.resolution))].join(',')}`);
  if (db.get("SELECT COUNT(*) n FROM candidates WHERE project_id=? AND quality='final'", p.id).n !== 0) throw new Error('还在跑「高清」那一档生成');
  const finJob = db.get("SELECT id FROM jobs WHERE project_id=? AND type='finalize' ORDER BY created_at DESC LIMIT 1", p.id);
  const finChildren = db.all('SELECT type FROM jobs WHERE parent_id=?', finJob.id).map((r) => r.type);
  if (finChildren.includes('render_segment')) throw new Error(`合成时又跑了视频生成：${finChildren.join(',')}`);
  if (db.get("SELECT COUNT(*) n FROM jobs WHERE project_id=? AND type='finalize'", p.id).n !== finBefore + 1) throw new Error('合成了不止一次');
  if (!reqs.some((q) => q.usage)) throw new Error('没有记录生成用量（P6：联调要用 completion_tokens 校准）');
  // d) 每段选中的那一版，嘴型是按最新配音对好的
  const { latestScript } = await import('../server/src/pipeline/script.js');
  const { segVoiceHash } = await import('../server/src/pipeline/render.js');
  const scNow = latestScript(app.ctx.services, p.id);
  for (const s of p.segments) {
    const row = db.get('SELECT s.start st, s.end en, c.voice_hash vh FROM segments s JOIN candidates c ON c.id=s.chosen_candidate_id WHERE s.id=?', s.id);
    if (!row) throw new Error(`第 ${s.index + 1} 段没有选中的一版`);
    if (row.vh !== segVoiceHash(scNow, { start: row.st, end: row.en })) throw new Error(`第 ${s.index + 1} 段嘴型没对上最新配音`);
  }
  // e) 积分明细里不再有「小样」「高清」这种说法
  const led2 = (await api('/api/me/credits')).ledger;
  if (led2.some((l) => /小样|高清/.test(l.reason || ''))) throw new Error(`积分明细里还有旧说法：${led2.map((l) => l.reason).filter((r) => /小样|高清/.test(r)).join('、')}`);
  // d2) 改过的那句：配音已经是最新的
  const { voiceLineHash } = await import('../server/src/pipeline/compose.js');
  const lineNow = p.script.lines[lineIdx];
  if (lineNow.pendingVoice) throw new Error('改过的那句还没重配就合成了');
  const vline = (scNow.voice?.lines || []).find((v) => v.index === lineIdx);
  if (!vline || vline.hash !== voiceLineHash(lineNow.text, scNow.voice?.voiceId, scNow.voice?.speed)) throw new Error('成片里那句配音不是最新的');
  // f) 改过那句覆盖的段：这一段的对口型只多 1 笔（同一版同一份配音不对两次）
  const lipDelta = lipCount(faceSeg.index + 1) - lipBefore;
  const expectLip = faceHasFace && app.ctx.cfg.lipsync.provider !== 'none' ? 1 : 0;
  if (lipDelta !== expectLip) throw new Error(`第 ${faceSeg.index + 1} 段对口型应只多 ${expectLip} 笔，实际 ${lipDelta} 笔`);
  log(`每段直出 720p ✓，合成不重跑生成 ✓，改文案后嘴型已对齐 ✓，改一句立刻合成：成片那句声音 / 字幕 / 嘴型都是新的 ✓，合成中改字被拦 ✓，这一段对口型只扣 ${lipDelta} 笔 ✓（合成子任务：${finChildren.join('/') || '无'}）`);

  const r = p.renders[0];
  const out = join(dataDir, 'final.mp4');
  writeFileSync(out, Buffer.from(await (await fetch(r.videoUrl)).arrayBuffer()));
  const meta = await readMetadata(out);
  const info = await probe(out);
  if (!meta.AIGC || !info.hasAudio) throw new Error('成片缺少 AI 标识或音轨');
  log(`成片 ${info.width}×${info.height} ${info.duration}s（AI 标识 ✓，有声音 ✓）`);
  // 字幕与花字（默认路径）：花字内容按契约、样式和位置按全片统一的风格锚；参考视频先擦字、提示词要求干净画面
  const tc = JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', p.id).settings).textContract || [];
  if (!tc.length || !tc.some((t) => t.action === 'replace') || !tc.some((t) => t.style === '字幕' && t.action === 'delete')) throw new Error('文字契约不对');
  const sbAll = JSON.parse(db.get('SELECT storyboard FROM projects WHERE id=?', p.id).storyboard);
  const anchor = sbAll.styleAnchor;
  if (!anchor?.textStyle?.title) throw new Error('没有全片统一的文字样式（风格锚）');
  if (!sbAll.shots.every((x) => Array.isArray(x.vision?.framesSent) && x.vision.framesSent.length)) throw new Error('镜头没有记下送出去给 AI 看的帧');
  const { styledOverlays } = await import('../server/src/pipeline/texts.js');
  const ov = styledOverlays(tc, anchor);
  if (!ov.length) throw new Error('没有可叠的花字');
  for (const o of ov) {
    if (o.box.y < 0.06 - 1e-9 || o.box.y > 0.70 + 1e-9 || o.box.y + o.box.h > 0.82 + 1e-9) throw new Error(`花字出了安全区：${o.text} y=${o.box.y}`);
  }
  log(`花字按全片统一样式排版 ✓（${ov.length} 处，标题 ${anchor.textStyle.title.color}/${anchor.textStyle.title.anim}，字幕位置 ${anchor.layout.subtitleY}）`);
  const seg0 = db.get('SELECT masked_keys, chosen_candidate_id c FROM segments WHERE project_id=? AND idx=0', p.id);
  const req0 = JSON.parse(db.get('SELECT request FROM candidates WHERE id=?', seg0.c).request);
  if (!JSON.parse(seg0.masked_keys).clean || !/_clean|_mask_/.test(req0.refKey) || !/画幅保持干净|不要出现任何文字/.test(`${req0.prompt}${req0.draftPrompt || ""}`)) throw new Error('参考视频没有先擦字 / 提示词没要求干净画面');
  const sbSrc = JSON.parse(db.get('SELECT storyboard FROM projects WHERE id=?', p.id).storyboard).source;
  if (!sbSrc.bgmKey) throw new Error(`没有保留原片背景音乐${sbSrc.bgmFallback ? `（回退原因：${sbSrc.bgmFallback}）` : ''}`);
  if (sbSrc.bgmFallback) throw new Error(`原片背景音乐没分出来却也没报错：${sbSrc.bgmFallback}`);
  log(`字幕与花字：原片 ${tc.length} 处文字 → ${tc.map((t) => t.action).join('/')}，参考帧先擦字、成片花字按全片统一样式叠字；原片背景音乐分离并过了检查 ✓`);

  // 成片完成时客户端自动存到本地文件夹
  await until('自动存到本地', async () => (await api('/api/works?filter=done')).works.find((x) => x.id === p.id)?.localSaved);
  log('成片已自动存到本地文件夹，我的作品显示「已存到本地」✓');
  // ⑥ 我的作品：状态、下载、再做一条
  const works = (await api('/api/works?filter=done')).works;
  const w = works.find((x) => x.id === p.id);
  if (!w || w.status.text !== '已完成 · 可下载' || !w.downloadUrl || !w.title) throw new Error('我的作品里状态不对');
  if (w.daysLeft !== 15) throw new Error(`作品应保存 15 天，实际 ${w.daysLeft}`);
  const again = await api(`/api/projects/${p.id}/again`, { method: 'POST' });
  const ag = await proj(again.projectId);
  if (ag.state !== 'ready') throw new Error(`再做一条应停在确认页，实际 ${ag.state}`);
  if (!ag.selectedBenchmarkId) throw new Error('再做一条没记下要做的那条爆款');
  if (jobsOf(again.projectId, 'analyze_benchmark').length) throw new Error('再做一条不该提前看原视频');
  log('我的作品：已完成 · 可下载、保存 15 天、再做一条停在确认页（不提前看原视频）✓');

  // ⑥b 变装视频（2026-12-17）：对标是卡点变装、原片两套衣服，客户只 @ 了一件
  //     → 确认页提示像换装；看完原视频停下来等补（不扣做视频的钱）；选好两件后每段按对应那套换
  {
    const vz = await api(`/api/projects/${p.id}/again`, { method: 'POST' });
    const vid = vz.projectId;
    // 假装换成一条变装视频：「再做一条」复制过来的类型识别结果（上一条认出的口播）也一并去掉，让系统按这条重新认
    db.run("UPDATE benchmarks SET item=json_remove(json_set(item, '$.title', '一秒卡点变装 #ootd'), '$.videoTypeAuto') WHERE project_id=?", vid);
    let v = await proj(vid);
    if (!v.benchmarks.find((b) => b.id === v.selectedBenchmarkId)?.outfitHint) throw new Error('确认页应提示「像是换装视频」');
    const pb = (await api('/api/products', { method: 'POST', body: { name: '黑色吊带裙', sellingPoint: '垂坠显瘦', immutable: '纯黑', assetIds: pa.map((a) => a.id) } })).product;
    // D100：确认页上这条认成 / 选成「卡点变装」（这里只改了库里的标题，开工下载时模拟平台会把原标题写回去，所以显式带上类型）
    await api(`/api/projects/${vid}/start`, { method: 'POST', body: { brief: `穿这件 @[和田玉手镯](product:${product.id})`, videoType: 'outfit' } });
    v = await until('变装：看完原视频停下来等补产品', async () => { const x = await proj(vid); if (failed(x)) throw new Error(failed(x).error); return x.looks?.waiting && x; }, 300000);
    if (v.looks.items.length !== 2 || v.looks.need !== 2 || v.looks.have !== 1) throw new Error(`应识别出 2 套、需要 2 件、已选 1 件：${JSON.stringify({ n: v.looks.items.length, need: v.looks.need, have: v.looks.have })}`);
    const vidCost = () => db.get("SELECT COUNT(*) n FROM cost_ledger WHERE project_id=? AND kind='video'", vid).n;
    if (vidCost()) throw new Error('等补产品时不该扣做视频的钱');
    if (!v.segments.length || v.segments.some((s) => !s.looks.length)) throw new Error('每段都要知道自己穿第几套');
    log(`变装：确认页提示像换装 ✓；识别出 ${v.looks.items.length} 套（换装点 ${v.looks.items.slice(1).map((x) => x.ranges[0][0].toFixed(1) + 's').join('、')}），只选了 1 件 → 停下来等补、0 笔视频费 ✓`);
    const r = await api(`/api/projects/${vid}/looks`, { method: 'PUT', body: { items: { 1: { kind: 'product', productId: product.id }, 2: { kind: 'product', productId: pb.id } } } });
    if (r.project.looks.waiting) throw new Error('选好后还在等');
    v = await until('变装：选好后每段做完', async () => { const x = await proj(vid); if (failed(x)) throw new Error(failed(x).error); return x.segments.length && x.readyCount === x.segments.length && x; }, 400000);
    const names = { [product.id]: '和田玉手镯', [pb.id]: '黑色吊带裙' };
    for (const s of v.segments) {
      const req = JSON.parse(db.get('SELECT request FROM candidates WHERE segment_id=? ORDER BY created_at DESC LIMIT 1', s.id)?.request || '{}');
      const want = [...new Set(s.looks.map((x) => (x.id === 1 ? names[product.id] : names[pb.id])))];
      for (const w of want) if (!String(req.draftPrompt || '').includes(w)) throw new Error(`第 ${s.index + 1} 段（${s.looks.map((x) => x.label).join('+')}）的提示词里没有「${w}」`);
      if (want.length === 1 && String(req.draftPrompt || '').includes(want[0] === '黑色吊带裙' ? '和田玉手镯' : '黑色吊带裙')) throw new Error(`第 ${s.index + 1} 段混进了另一套的产品`);
    }
    if (!(await proj(vid)).looks.locked) throw new Error('开始做视频后对位应锁住');
    // 2026-12-25（D102）：卡点变装的标题照原片一字不改放回去，不自动写新的
    const vtc = JSON.parse(db.get('SELECT settings FROM projects WHERE id=?', vid).settings).textContract || [];
    if (!vtc.length || vtc.some((t) => t.action !== 'delete' && !(t.verbatim && t.text === t.original))) throw new Error(`变装的字应照原片一字不改：${JSON.stringify(vtc).slice(0, 300)}`);
    if ((await proj(vid)).textsKept !== vtc.some((t) => t.verbatim)) throw new Error('变装：成片页应写明标题照原视频放回去');
    log(`变装：选好两件 → ${v.segments.length} 段各按自己那套换（${v.segments.map((s) => s.looks.map((x) => x.name).join('→')).join(' / ')}）✓；开始做后对位锁住 ✓`);
  }

  // ⑥c 口播长度适配（2026-12-17）：@ 自己的口播稿
  //     稿子比原片长 → 原片照做 + 片尾从最后一段尾帧续拍，成片 ≈ 配音说完 + 1 秒，配音原速不压缩；
  //     稿子比原片短 → 只做原片前段（截在一句话末尾）
  {
    const D = (await proj(p.id)).storyboard.source.durationSec;
    app.ctx.cfg.video.parallel = true; // 口播作品：第 1 段做好后其余段同时提交
    const unit = '这条裙子穿上特别显瘦。'; // 10 个字
    const mkScript = async (name, n) => (await api('/api/scripts', { method: 'POST', body: { name, text: unit.repeat(n) } })).id;
    const longId = await mkScript('长口播稿', Math.ceil(((D + 6) * 5) / 10));
    const shortId = await mkScript('短口播稿', Math.max(2, Math.floor((D * 0.35 * 5) / 10)));
    // 长
    const lp = (await api(`/api/projects/${p.id}/again`, { method: 'POST' })).projectId;
    let x = await proj(lp);
    await api(`/api/projects/${lp}/brief`, { method: 'PUT', body: { brief: `用这个 @[长口播稿](script:${longId})` } });
    x = await proj(lp);
    if (!x.scriptPlan || x.scriptPlan.mode !== 'extend') throw new Error(`确认页应预估「片尾续拍」：${JSON.stringify(x.scriptPlan)}`);
    await api(`/api/projects/${lp}/start`, { method: 'POST', body: { brief: `用这个 @[长口播稿](script:${longId})` } });
    x = await until('口播长：每段（含片尾续拍）做完', async () => { const y = await proj(lp); if (failed(y)) throw new Error(failed(y).error); return y.segments.length && y.readyCount === y.segments.length && y.segments.some((s) => s.kind === 'tail') && !y.jobs.some((j) => ['make', 'render'].includes(j.type) && ['queued', 'running', 'waiting'].includes(j.status)) && y; }, 400000);
    if (!x.script.lines.every((l) => l.custom)) throw new Error('客户的稿子应原样念');
    // D103：再做一条直接用上一条看过的结果 —— 不重新认口播、不重新逐镜头看图，也不重复扣这两笔
    const seen = db.all("SELECT kind, note FROM cost_ledger WHERE project_id=? AND (note='口播转写' OR note LIKE '视觉模型逐镜头标注%')", lp);
    if (seen.length) throw new Error(`再做一条不该重新看原视频：${JSON.stringify(seen)}`);
    if (!db.get("SELECT id FROM job_events WHERE project_id=? AND message LIKE '这条原片上次看过了%'", lp)) throw new Error('再做一条应直接用上次看过的结果');
    if (JSON.stringify(JSON.parse(db.get('SELECT storyboard FROM projects WHERE id=?', lp).storyboard).shots).includes(p.id)) throw new Error('再做一条不该引用上一条作品的文件');
    log('再做一条：原片和看过的结果直接复用，没有重新看、没有重复扣费 ✓');
    const sbL = db.get('SELECT storyboard FROM projects WHERE id=?', lp);
    const fin = JSON.parse(sbL.storyboard).timeline.final;
    const tails = x.segments.filter((s) => s.kind === 'tail');
    log(`口播长：${x.script.lines.length} 句原样念，配音说到 ${fin.speechEnd.toFixed(1)}s（原片 ${D.toFixed(1)}s）→ 片尾续拍 ${tails.length} 截共 ${fin.tailSec.toFixed(1)}s ✓`);
    // 配音没有被压缩：每句配音时长 ≈ 字数 / 4.5（mock 语速）
    const vl = JSON.parse(db.get('SELECT voice FROM scripts WHERE project_id=? ORDER BY version DESC LIMIT 1', lp).voice).lines;
    if (vl.some((v) => v.duration < (unit.length / 4.5) * 0.85)) throw new Error('有句子的配音被压缩了');
    if (x.music?.plan === 'ask') await api(`/api/projects/${lp}/bgm`, { method: 'POST', body: { mode: 'none' } });
    await api(`/api/projects/${lp}/finalize`, { method: 'POST' });
    const rd = await until('口播长：合成成片', async () => { const r = db.get("SELECT * FROM renders WHERE project_id=? AND status IN ('succeeded','failed') ORDER BY version DESC LIMIT 1", lp); if (r?.status === 'failed') throw new Error(`合成失败：${r.error}`); return r; }, 400000);
    // 2026-12-18 口播作品：人物在每段画面里自己开口说（提示词用口播模板），不对口型；成片按每段生成出来的长度拼
    const reqs = db.all("SELECT c.request, c.lipsync_key FROM candidates c JOIN segments s ON s.id=c.segment_id WHERE c.project_id=? AND c.status='succeeded' AND COALESCE(s.kind,'copy')!='tail'", lp).map((r) => ({ req: JSON.parse(r.request || '{}'), lip: r.lipsync_key }));
    if (!reqs.length || !reqs.every((r) => /^(参考|以)@?视频1?.*将口播稿改成："/.test(r.req.prompt || '') || /将口播稿改成："/.test(r.req.prompt || ''))) throw new Error(`口播作品的提示词应是口播模板：${reqs.map((r) => (r.req.prompt || '').slice(0, 40)).join(' | ')}`);
    if (reqs.some((r) => r.lip)) throw new Error('口播作品不该再对口型');
    // D95：口播提示词照 12-19 珠宝口播 v2 的结构（只说新口播、字幕花字逐条写死）
    if (!reqs.every((r) => /口播：全程只说上面这[句段]新口播，一个字不多、一个字不少/.test(r.req.prompt || ''))) throw new Error(`口播作品的提示词应写「只说新口播」：${reqs.map((r) => (r.req.prompt || '').slice(0, 80)).join(' | ')}`);
    if (db.all("SELECT * FROM cost_ledger WHERE project_id=? AND kind='lipsync'", lp).length) throw new Error('口播作品不该有对口型的费用');
    const rdOpts = JSON.parse(rd.options || '{}');
    if (rdOpts.bgmUsed !== 'model') throw new Error(`口播作品的声音应来自每段视频（bgmUsed=model），实际 ${rdOpts.bgmUsed}`);
    // 同时提交：render 任务记了「其余 N 段同时提交（背景统一参考第 1 段的画面）」；第 2 段起带 sceneKey、不接上一段末帧
    const rj = jobsOf(lp, 'render').at(-1);
    const parMsg = app.ctx.queue.events(rj.id).find((e) => /同时提交/.test(e.message || ''));
    if (!parMsg) throw new Error('口播作品应在第 1 段做好后把其余段同时提交');
    const kidPayloads = jobsOf(lp, 'render_segment').map((j) => JSON.parse(j.payload || '{}'));
    const copyKids = kidPayloads.filter((x) => x.sceneKey !== undefined);
    if (!copyKids.length || copyKids.some((x) => x.relayKey)) throw new Error('同时提交的段不该再接上一段末帧');
    if (!/背景统一参考第 1 段/.test(parMsg.message) || !copyKids.some((x) => x.sceneKey)) throw new Error('背景换相近场景时，其余段应拿第 1 段画面当背景参考');
    if (!copyKids.some((x) => /scene_plate_/.test(x.sceneKey || ''))) throw new Error('背景参考图应先去人去字（scene_plate）');
    // 口播核对：每段都核对过（mock 听到的就是该说的 → 通过）
    const checks = db.all("SELECT c.qc FROM candidates c JOIN segments s ON s.id=c.segment_id WHERE c.project_id=? AND c.status='succeeded'", lp).map((r) => JSON.parse(r.qc || '{}').speech).filter(Boolean);
    if (!checks.length || checks.some((x) => !x.ok)) throw new Error(`每段出片后应做口播核对且通过：${JSON.stringify(checks).slice(0, 200)}`);
    log(`同时提交：${parMsg.message} ✓`);
    log(`口播长：每段提示词是口播模板（人物自己开口说）、不对口型 ✓；成片 ${rd.duration.toFixed(1)}s 用每段自带的声音 ✓；字幕花字交给模型（${x.textMode}）✓`);
    // 短
    const sp = (await api(`/api/projects/${p.id}/again`, { method: 'POST' })).projectId;
    await api(`/api/projects/${sp}/start`, { method: 'POST', body: { brief: `用这个 @[短口播稿](script:${shortId})` } });
    const y = await until('口播短：看完原视频、配好音', async () => { const z = await proj(sp); if (failed(z)) throw new Error(failed(z).error); return z.scriptPlan?.basis === 'voice' && z; }, 300000);
    const tl = JSON.parse(db.get('SELECT storyboard FROM projects WHERE id=?', sp).storyboard).timeline;
    if (tl.mode !== 'cut' || !(tl.cutAt < D - 0.5)) throw new Error(`口播短应截取原片前段：${JSON.stringify(tl)}`);
    if (Math.max(...y.segments.map((s) => s.end)) > tl.cutAt + 0.01) throw new Error('截点之后不该再分段');
    if (y.segments.some((s) => s.kind === 'tail')) throw new Error('口播短不该续拍');
    await api(`/api/projects/${sp}/pause`, { method: 'POST' });
    log(`口播短：只用原片前 ${tl.cutAt.toFixed(1)}s（原片 ${D.toFixed(1)}s，截在句末）✓；成片预计 ${y.scriptPlan.outSec.toFixed(1)}s ✓`);
  }
  // 保存期限：到期前 3 天提醒（站内 + 桌面），到期清理
  const { sweepRetention } = await import('../server/src/pipeline/storage-life.js');
  db.run('UPDATE projects SET expires_at=?, reminded_at=NULL WHERE id=?', Date.now() + 2 * 86400e3 + 60e3, p.id);
  sweepRetention(app.ctx.services);
  if (!(await api('/api/notifications')).notifications.some((n) => n.title.includes('还有 3 天到期') || n.title.includes('还有 2 天到期'))) throw new Error('到期前没提醒');
  const keepExp = db.get('SELECT expires_at FROM projects WHERE id=?', p.id).expires_at;
  db.run('UPDATE projects SET expires_at=? WHERE id=?', Date.now() - 1000, p.id);
  sweepRetention(app.ctx.services);
  if ((await api('/api/works')).works.find((x) => x.id === p.id).status.text !== '已过期') throw new Error('过期没清理');
  log('保存期限：到期前 3 天提醒下载、到期自动清理 ✓');

  // ⑦ 批量做：新找一批，勾两条一起开始，各自一张作品卡
  let q = (await api('/api/works', { method: 'POST', body: { brief: '' } })).project;
  // 这次遇到验证码不去拖：用弹窗出路「先用已找到的 N 条」（弹窗不能困住用户）
  let chose = null;
  q = await until('第二次找爆款', async () => {
    const x = await proj(q.id); if (failed(x)) throw new Error(failed(x).error);
    if (!chose) { const it = (await api('/api/interactions')).interactions[0]; if (it) { if (typeof it.found !== 'number') throw new Error('验证弹窗缺少「已找到 N 条」'); chose = { found: it.found }; await api(`/api/interactions/${it.id}/choice`, { method: 'POST', body: { choice: 'finishNow' } }); } }
    return x.findProgress?.status === 'done' && x.benchmarks.length >= 2 && x;
  });
  if (!chose) throw new Error('第二次找爆款应遇到验证并能选「先用已找到的」');
  log(`验证弹窗（已找到 ${chose.found} 条）选「先用已找到的」→ 直接出结果 ${q.benchmarks.length} 条 ✓`);
  // 之后下载原视频时抖音还会要验证：这次在弹窗里拖一下完成
  const solver2 = setInterval(async () => { try { for (const it of (await api('/api/interactions')).interactions) { const fr = await fetch(`${base}/api/interactions/${it.id}/frame`, { headers: { cookie } }); if (fr.status === 200) await api(`/api/interactions/${it.id}/input`, { method: 'POST', body: { events: [{ type: 'down', x: 0.1, y: 0.5 }, { type: 'move', x: 0.9, y: 0.52 }, { type: 'up', x: 0.9, y: 0.52 }] } }); } } catch (_) {} }, 700);
  const bat = await api(`/api/projects/${q.id}/batch`, { method: 'POST', body: { benchmarkIds: q.benchmarks.slice(0, 2).map((b) => b.id), brief: '批量做 @[和田玉手镯](product:' + product.id + ')' } });
  if (bat.projects.length !== 2) throw new Error('批量做应建两条作品');
  await until('批量开始制作', async () => { for (const id of bat.projects) { const x = await proj(id); if (x.state !== 'making' || !x.script) return false; } return true; }, 300000);
  log('批量做：勾 2 条 → 我的作品里 2 张卡，各自自动开始制作 ✓');
  // 作品恢复：制作中途服务端重启，作品状态完整恢复并接着做完
  await app.close();
  app = await createApp({}, { logger: false });
  app.ctx.cfg.video.parallel = false;
  app.ctx.cfg.video.speechAi = false;
  await app.listen({ port, host: '127.0.0.1' });
  app.ctx.services.listenPort = port;
  db = app.ctx.db;
  await api('/api/me');
  await until('重启后客户端重连', async () => (await api('/api/client')).online);
  await until('重启后接着做完', async () => { for (const id of bat.projects) { const x = await proj(id); const f = failed(x); if (f) throw new Error(`${f.label}：${f.error}`); if (!(x.segments.length && x.readyCount === x.segments.length)) return false; } return true; }, 400000);
  clearInterval(solver2);
  log('服务端重启后：两条作品状态完整恢复，分段接着做完 ✓');

  // ⑧ 积分：每笔 = 成本×100（1 元 = 100 积分）×2 向上取整，整数；客户能看到的数据里没有实现细节
  const rows = db.all('SELECT cost_yuan, credits, note FROM cost_ledger WHERE project_id=?', p.id);
  // 识别视频类型由平台承担（D100）：成本照记、不扣积分
  const platformPaid = (x) => /识别视频类型/.test(x.note || '');
  for (const x of rows) if (platformPaid(x) ? x.credits !== 0 : x.credits !== (x.cost_yuan > 0 ? Math.ceil(x.cost_yuan * perYuan * 2 - 1e-9) : 0)) throw new Error(`单笔扣费不对：成本 ${x.cost_yuan} 扣了 ${x.credits}`);
  const cr = await api('/api/me/credits');
  if (cr.ledger.some((l) => !Number.isInteger(l.delta) || !Number.isInteger(l.balance))) throw new Error('出现小数积分');
  log(`积分：每笔 = 成本×${perYuan}×2 向上取整、全是整数 ✓`);
  assertClean(await proj(p.id), '作品详情');
  assertClean(await api('/api/works'), '我的作品');
  assertClean(await api('/api/notifications'), '通知');
  assertClean(cr, '积分明细');
  log('客户能看到的数据里没有实现细节用词 ✓');
  // ⑨ 存原视频失败时的兜底：09b 用流程图原句，开工仍然成功（回退到客户端下载）
  {
    // 新开一条来测兜底（找爆款 → 用这条做 → 存原视频失败 → 开工）；这轮可能又遇到验证，随手帮忙完成
    const solverF = setInterval(async () => { try { for (const it of (await api('/api/interactions')).interactions) { const fr = await fetch(`${base}/api/interactions/${it.id}/frame`, { headers: { cookie } }); if (fr.status !== 200) continue; await api(`/api/interactions/${it.id}/input`, { method: 'POST', body: { events: [{ type: 'down', x: 0.1, y: 0.5 }, { type: 'move', x: 0.9, y: 0.52 }, { type: 'up', x: 0.9, y: 0.52 }] } }); } } catch (_) {} }, 800);
    let fpj = (await api('/api/works', { method: 'POST', body: { brief: '' } })).project;
    fpj = await until('兜底用例：找爆款完成', async () => {
      const x = await proj(fpj.id); if (failed(x)) throw new Error(failed(x).error);
      return x.findProgress?.status === 'done' && x.benchmarks.length && x;
    });
    clearInterval(solverF);
    const qb = fpj.benchmarks[0];
    if (qb) {
      process.env.MOCK_DOWNLOAD_FAIL = '1';
      const fp = (await api(`/api/projects/${fpj.id}/use`, { method: 'POST', body: { benchmarkId: qb.id } })).project;
      await api(`/api/projects/${fp.id}/benchmarks/${qb.id}/fetch-source`, { method: 'POST' });
      const st = await until('下载失败被记下来', async () => { const b = (await proj(fp.id)).benchmarks.find((x) => x.id === qb.id); return b?.saved?.status === 'failed' && b.saved.status; }, 90000);
      if (st !== 'failed') throw new Error('下载失败没有记成 failed');
      // 26 屏 ⑦：存失败要告诉客户原因，「换一条」是主按钮
      await uiStep('09b 原视频存失败时显示原因', async (page) => {
        await page.goto(`${base}/works/${fp.id}`);
        await page.getByText('这条原视频暂时打不开', { exact: false }).waitFor({ timeout: 20000 });
        if (!(await page.locator('.confirm2-l button.btn.primary', { hasText: '换一条' }).count())) throw new Error('「换一条」不是主按钮');
      });
      await api(`/api/projects/${fp.id}/start`, { method: 'POST', body: {} });
      await until('开工后回退客户端下载', async () => app.ctx.db.get("SELECT COUNT(*) n FROM agent_commands c JOIN jobs j ON j.id=c.job_id WHERE j.project_id=? AND j.type='analyze_benchmark' AND c.type='media.downloadAndPrep'", fp.id).n > 0, 120000);
      delete process.env.MOCK_DOWNLOAD_FAIL;
      const aj = jobsOf(fp.id, 'analyze_benchmark')[0];
      if (aj) await api(`/api/jobs/${aj.id}/cancel`, { method: 'POST' }).catch(() => {});
      log('存原视频失败 → 09b 兜底；开工回退客户端下载仍然成功 ✓');
    }
  }
  await browser?.close();
  if (uiFails.length) throw new Error(`界面步骤没通过：\n${uiFails.join('\n')}`);
  if (!HAS_UI) log('⚠ web/dist 没 build，界面步骤都跳过了（先 npx vite build）');
  log(`✅ 最小闭环端到端通过，产物：${out}`);
  if (process.env.E2E_KEEP) {
    writeFileSync(process.env.E2E_KEEP, JSON.stringify({ base, projectId: p.id, searchProjectId: q.id, makingId: bat.projects[1], readyId: again.projectId, login: 'e2e@example.com', password: 'e2e-password' }));
    log(`服务端保持运行：${base}（Ctrl+C 结束）`);
    await new Promise(() => {});
  }
} catch (e) {
  exit = 1;
  console.error('❌ 端到端失败：', e.message);
  try { console.error(app.ctx.db.all("SELECT type,status,error,wait_reason FROM jobs WHERE status IN ('failed','waiting') ORDER BY created_at DESC LIMIT 8")); } catch (_) {}
}
await app.close();
process.exit(exit);
