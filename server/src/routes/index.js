// 全部 HTTP 路由。
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { id as newId, now, j } from '../db/index.js';
import { assertNotFinalizingIn } from './works.js';

/** M2：合成选项只认 subtitles（布尔）与 bgm（mode 限枚举）；label / aiLabel 等一律丢 */
/** 这条作品合成时会用什么音乐（和 compose 同一套规则；没看完原片时返回 null） */
function musicPlan(p, opts = {}) {
  if (!p?.storyboard?.source) return null;
  return pickBgm({ opts: { bgm: p.settings?.bgm || { mode: 'original' }, ...opts }, src: p.storyboard.source, hasSpeech: narrationOf(p.storyboard).present, modelAudio: !!p.storyboard?.timeline?.custom && p.settings?.speechMode !== 'tts' });
}

function pickComposeOptions(raw = {}) {
  const out = {};
  if (raw?.subtitles !== undefined) out.subtitles = !!raw.subtitles;
  if (raw?.bgm && typeof raw.bgm === 'object') {
    const mode = ['original', 'ambient', 'licensed', 'none', 'upload'].includes(raw.bgm.mode) ? raw.bgm.mode : undefined;
    if (mode) out.bgm = { mode, ...(raw.bgm.assetId ? { assetId: String(raw.bgm.assetId) } : {}) };
  }
  return out;
}
import { publicAccount } from '../auth/index.js';
import { validVoiceId } from '../services.js';
import { publicJob, publicInteraction, customerJob } from '../services.js';
import { configSummary } from '../config.js';
import { AppError, ERR, GOALS, GOAL_KEYS, INDUSTRIES, PLATFORMS, goalOf, outfitHint, splitScript, estimateSec, planTimeline, TIMING } from '@lj/shared';
import { latestScript, narrationOf } from '../pipeline/script.js';
import { pickBgm, bgmAskText } from '../pipeline/compose.js';
import { segRow, candRows, setSeg, segVoiceHash } from '../pipeline/render.js';
import { scrub, customerError } from '../customer-text.js';
import { registerWorkRoutes, segmentStatus, workStatus, failedOf } from './works.js';
import { assetTips, personTips } from '../material-tips.js';
import { portraitRow, prepareSelfie, sceneAsset, noLooks } from '../pipeline/assets.js';
import { customScriptOf, textModeOf, speechByModel } from '../pipeline/timeline.js';
import { JOB_LABELS } from '../pipeline/index.js';
import { stylingView } from '../pipeline/outfit-whole.js';
import { mimeOf } from '../providers/storage/index.js';

const COOKIE = 'lj_session';
const CONSENT_VERSION = '2026-11-v1';
export const RIGHTS_TEXT = '我确认这些素材是我本人的，或已获得授权。';
export const VOICE_RIGHTS_TEXT = '这是我本人的声音，或已获本人授权。';
export const PORTRAIT_CONSENT_TEXT = '肖像使用授权书：本人同意将本人肖像照片及人像认证信息提供给「灵感引擎·短视频版」及其受托的技术服务方，仅用于在本人账号下生成短视频；本人可随时撤回授权并删除人像。';

function parseCookies(h = '') { return Object.fromEntries(String(h).split(';').map((s) => s.trim().split('=')).filter((x) => x[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))])); }
const bad = (msg) => new AppError(ERR.BAD_INPUT, msg);
/** v.douyin.com 短链接 → 跟一次跳转拿到作品 ID（拿不到返回 undefined，由调用方报错） */
export async function resolveDouyinShortLink(url, fetchImpl = fetch) {
  try {
    let cur = url;
    for (let i = 0; i < 4; i++) {
      const r = await fetchImpl(cur, { method: 'GET', redirect: 'manual', headers: { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)' }, signal: AbortSignal.timeout(8000) });
      const loc = r.headers?.get?.('location') || '';
      const id = String(loc || r.url || '').match(/(?:video\/|note\/|modal_id=)(\d{15,20})/)?.[1];
      if (id) return id;
      if (!loc) return undefined;
      cur = new URL(loc, cur).toString();
    }
  } catch (_) {}
  return undefined;
}
const notFound = (msg = '不存在') => Object.assign(new AppError('NOT_FOUND', msg), { statusCode: 404 });

export function registerRoutes(app) {
  const { cfg, db, queue, billing, auth, bridge, providers, services: S } = app.ctx;

  app.addContentTypeParser(['application/octet-stream', 'image/jpeg', 'image/png'], { parseAs: 'buffer', bodyLimit: 600 * 1024 * 1024 }, (_req, body, done) => done(null, body));

  // —— 鉴权 ——
  app.decorateRequest('account', null);
  app.decorateRequest('sessionKind', null);
  app.addHook('onRequest', async (req) => {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : parseCookies(req.headers.cookie)[COOKIE];
    const r = auth.resolve(token);
    if (r) { req.account = r.account; req.sessionKind = r.kind; req.token = token; }
  });
  const need = (req) => { if (!req.account) throw Object.assign(new AppError('UNAUTHORIZED', '请先登录'), { statusCode: 401 }); return req.account; };
  const needAdmin = (req) => { const a = need(req); if (a.role !== 'admin') throw Object.assign(new AppError('FORBIDDEN', '需要管理员权限'), { statusCode: 403 }); return a; };
  const setCookie = (reply, token, remember = true) => reply.header('set-cookie', `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax${remember ? `; Max-Age=${30 * 86400}` : ''}${cfg.publicUrl.startsWith('https') ? '; Secure' : ''}`);

  const benchmarkInfo = () => ({ benchmarkProvider: S.useRedfox?.('douyin') ? 'redfox' : 'client', douyinLoginRequired: !S.useRedfox?.('douyin') });
  app.get('/api/health', async () => ({ ok: true, mode: cfg.providerMode, time: now(), ...benchmarkInfo() }));
  app.get('/api/meta', async () => ({
    industries: INDUSTRIES, goals: GOAL_KEYS.map((k) => ({ key: k, short: GOALS[k].short, desc: GOALS[k].positioning, cta: GOALS[k].cta })),
    platforms: Object.entries(PLATFORMS).map(([k, v]) => ({ key: k, ...v })), providerMode: cfg.providerMode, embeddedMockClient: cfg.embeddedMockClient,
    rightsText: RIGHTS_TEXT, voiceRightsText: VOICE_RIGHTS_TEXT, portraitConsentText: PORTRAIT_CONSENT_TEXT, consentVersion: CONSENT_VERSION, voices: providers.tts.voices || [],
    portraitLibrary: providers.portrait.libraryEnabled, candidatesPerSegment: cfg.video.candidates, lipsync: providers.lipsync.enabled,
    credits: { perYuan: cfg.billing.creditPerYuan },
    ...benchmarkInfo(),
  }));

  app.post('/api/auth/register', async (req, reply) => {
    if (!cfg.allowSelfRegister) throw new AppError(ERR.BAD_INPUT, '请联系你的专属顾问开通账号');
    const a = auth.register(req.body || {});
    const token = auth.createSession(a.id);
    setCookie(reply, token, true);
    S.ensureEmbeddedClient(a.id, auth);
    return { account: publicAccount(a) };
  });
  app.post('/api/auth/login', async (req, reply) => {
    const a = auth.login(req.body || {});
    const token = auth.createSession(a.id);
    // 「在这台电脑上记住我」不勾：cookie 只在本次会话有效（关掉客户端要重新登录）
    setCookie(reply, token, req.body?.remember !== false);
    S.ensureEmbeddedClient(a.id, auth);
    return { account: publicAccount(a) };
  });
  app.post('/api/auth/logout', async (req, reply) => { auth.destroySession(req.token); reply.header('set-cookie', `${COOKIE}=; Path=/; Max-Age=0`); return { ok: true }; });
  app.get('/api/me', async (req) => {
    const a = need(req);
    S.ensureEmbeddedClient(a.id, auth);
    return { account: publicAccount(db.get('SELECT * FROM accounts WHERE id=?', a.id)), client: bridge.status(a.id), ...benchmarkInfo(), unread: db.get('SELECT COUNT(*) n FROM notifications WHERE account_id=? AND read=0', a.id).n };
  });
  app.patch('/api/me', async (req) => {
    const a = need(req);
    const b = req.body || {};
    const settings = { ...j(a.settings, {}), ...(b.settings || {}) };
    db.run('UPDATE accounts SET name=COALESCE(?,name), industry=COALESCE(?,industry), settings=? WHERE id=?', b.name ?? null, b.industry ?? null, settings, a.id);
    return { account: publicAccount(db.get('SELECT * FROM accounts WHERE id=?', a.id)) };
  });
  app.post('/api/me/password', async (req) => { const a = need(req); auth.changePassword(a.id, req.body?.oldPassword, req.body?.newPassword); return { ok: true }; });
  app.get('/api/me/credits', async (req) => {
    const a = need(req);
    const ledger = db.all('SELECT * FROM credit_ledger WHERE account_id=? ORDER BY created_at DESC LIMIT 300', a.id);
    // 按作品分组（P1-5）：扣了 / 退了 来自 cost_ledger；project_id 为空的归「素材与人物」
    const sums = db.all('SELECT project_id, SUM(credits) charged, SUM(refunded_credits) refunded, MAX(created_at) last FROM cost_ledger WHERE account_id=? GROUP BY project_id', a.id);
    const groups = [];
    for (const r of sums) {
      if (!r.project_id) { groups.push({ id: 'extras', name: '素材与人物', state: null, cover: null, charged: Math.round(r.charged), refunded: Math.round(r.refunded), last: r.last }); continue; }
      const p = db.get('SELECT id, name, state, cover FROM projects WHERE id=?', r.project_id);
      if (!p) continue;
      const rr = db.get("SELECT cover_key FROM renders WHERE project_id=? AND status='succeeded' ORDER BY version DESC LIMIT 1", p.id);
      groups.push({ id: p.id, name: p.name, state: p.state, cover: await coverOf(S, { render: rr, item: {}, project: p }), charged: Math.round(r.charged), refunded: Math.round(r.refunded), last: r.last });
    }
    // 每组自带自己的明细（不受上面「最近 300 笔」限制，展开后和表头合计对得上）
    for (const g of groups) {
      g.items = g.id === 'extras'
        ? db.all("SELECT * FROM credit_ledger WHERE account_id=? AND project_id IS NULL AND kind IN ('charge','refund') ORDER BY created_at DESC LIMIT 1000", a.id)
        : db.all('SELECT * FROM credit_ledger WHERE account_id=? AND project_id=? ORDER BY created_at DESC LIMIT 1000', a.id, g.id);
    }
    groups.sort((x, y) => (y.last || 0) - (x.last || 0));
    return { balance: billing.balance(a.id), ledger, groups };
  });

  // —— 充值（2026-12-09 拍板）：只记录充值意向 + 通知运营，没有任何支付入口 ——
  const advisorOf = (a) => {
    const s = j(a?.settings, {}).advisor || {};
    const d = cfg.recharge.advisor;
    return { name: s.name || d.name, qr: s.qr || d.qr, phone: s.phone || d.phone };
  };
  const perYuan = () => Number(cfg.billing.creditPerYuan) || 100;
  app.get('/api/recharge/options', async (req) => {
    const a = need(req);
    const per = perYuan();
    return { creditsPerYuan: per, minYuan: cfg.recharge.minYuan, tiers: cfg.recharge.tiersYuan.map((y) => ({ yuan: y, credits: Math.round(y * per) })), advisor: advisorOf(a) };
  });
  app.post('/api/recharge/intent', async (req) => {
    const a = need(req);
    const per = perYuan();
    const yuan = Math.round(Number(req.body?.yuan) || 0);
    if (!(yuan >= cfg.recharge.minYuan)) throw bad(`起充 ${cfg.recharge.minYuan} 元`);
    const credits = Math.round(yuan * per);
    const id = newId('ri');
    db.run('INSERT INTO recharge_intents(id,account_id,yuan,credits,tier,status,note,created_at) VALUES(?,?,?,?,?,?,?,?)',
      id, a.id, yuan, credits, req.body?.tier || null, 'open', '', now());
    for (const adm of db.all("SELECT id FROM accounts WHERE role='admin'")) S.notify(adm.id, { kind: 'billing', title: '有客户要充值', body: `${a.name || a.email || a.phone}：${yuan} 元 · 到账 ${credits} 积分` });
    return { intent: { id, yuan, credits, status: 'open', createdAt: now() }, advisor: advisorOf(a) };
  });

  // —— 事件流（SSE）——
  app.get('/api/events', async (req, reply) => {
    const a = need(req);
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const send = (ev) => { try { reply.raw.write(`data: ${JSON.stringify(ev)}\n\n`); } catch (_) {} };
    send({ type: 'hello', client: bridge.status(a.id) });
    const h = (ev) => send(ev);
    const hs = (st) => send({ type: 'client', client: st });
    S.bus.on(`acc:${a.id}`, h);
    bridge.bus.on(`status:${a.id}`, hs);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20000);
    req.raw.on('close', () => { clearInterval(ping); S.bus.off(`acc:${a.id}`, h); bridge.bus.off(`status:${a.id}`, hs); });
    for (const it of S.interactions.values()) if (it.accountId === a.id && it.status === 'open') send({ type: 'interaction', interaction: publicInteraction(it, S) });
    return reply;
  });

  // —— 项目 ——
  app.get('/api/projects', async (req) => {
    const a = need(req);
    const rows = db.all('SELECT * FROM projects WHERE account_id=? AND deleted_at IS NULL ORDER BY updated_at DESC', a.id);
    return { projects: await Promise.all(rows.map(async (p) => {
      const r = db.get("SELECT cover_key, version FROM renders WHERE project_id=? AND status='succeeded' ORDER BY version DESC LIMIT 1", p.id);
      const job = db.get("SELECT type,status,progress,progress_text FROM jobs WHERE project_id=? AND parent_id IS NULL AND status IN ('queued','running','waiting') ORDER BY created_at DESC LIMIT 1", p.id);
      return { id: p.id, name: p.name, industry: p.industry, goal: p.goal, stage: p.stage, status: p.status, autoMode: !!p.auto_mode, cover: r?.cover_key ? await S.url(r.cover_key) : p.cover, exports: r?.version || 0, activeJob: job ? { type: job.type, status: job.status, progress: job.progress, progressText: scrub(job.progress_text), label: JOB_LABELS[job.type] } : null, createdAt: p.created_at, updatedAt: p.updated_at, creditsUsed: Math.ceil(billing.projectCredits(p.id)) };
    })) };
  });
  app.post('/api/projects', async (req) => {
    const a = need(req);
    const b = req.body || {};
    if (!b.industry) throw bad('请选择行业');
    if (!GOAL_KEYS.includes(b.goal)) throw bad('请选择流量目标');
    const pid = newId('prj');
    const name = b.name || `${b.industry} · ${b.goal} · ${new Date().toLocaleDateString('zh-CN')}`;
    // 产品只收本账号的素材（和 PUT /product 同一口径）
    const bp = b.product && typeof b.product === 'object' ? b.product : {};
    const product = { name: String(bp.name || '').slice(0, 40), sellingPoints: String(bp.sellingPoints || '').slice(0, 500), immutable: bp.immutable && typeof bp.immutable === 'object' ? bp.immutable : {}, assetIds: (Array.isArray(bp.assetIds) ? bp.assetIds : []).filter((id) => { try { S.asset(id, a.id); return true; } catch { return false; } }).slice(0, 8) };
    db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,product,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)', pid, a.id, name, b.industry, b.goal, b.brief || '', b.platform || 'douyin', 'keywords', b.autoMode === false ? 0 : 1, { bgm: { mode: 'original' }, subtitles: true }, b.product ? product : {}, now(), now());
    if (b.startKeywords !== false) S.flow.keywords(pid);
    return { project: await projectView(S, pid) };
  });
  const own = (req) => { const a = need(req); return S.project(req.params.id, a.id); };
  registerWorkRoutes(app, { need, own, projectView });
  app.get('/api/projects/:id', async (req) => { own(req); return { project: await projectView(S, req.params.id) }; });
  app.patch('/api/projects/:id', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const b = req.body || {};
    const patch = {};
    // M2：settings 只认这几项；aiLabel / label / trustMode / needCredits / paused / textContract / sceneNote / extraAll 一律丢弃
    if (b.settings !== undefined) {
      const allowSet = ['subtitles', 'bgm', 'voiceSpeed', 'voiceId'];
      const clean = {};
      for (const k of allowSet) if (b.settings?.[k] !== undefined) clean[k] = b.settings[k];
      if (clean.voiceId !== undefined) { try { clean.voiceId = validVoiceId(S, p.account_id, clean.voiceId); } catch (e) { throw bad('这个声音不能用，换一个吧'); } }
      b.settings = clean;
    }
    for (const k of ['name', 'brief', 'industry', 'goal']) if (b[k] !== undefined) patch[k] = String(b[k]);
    if (b.goal && !GOAL_KEYS.includes(b.goal)) throw bad('流量目标不正确');
    if (b.autoMode !== undefined) patch.auto_mode = b.autoMode ? 1 : 0;
    if (b.settings) patch.settings = { ...p.settings, ...b.settings };
    S.updateProject(p.id, patch);
    return { project: await projectView(S, p.id) };
  });
  app.delete('/api/projects/:id', async (req) => {
    const p = own(req);
    for (const jb of db.all("SELECT id FROM jobs WHERE project_id=? AND status IN ('queued','running','waiting')", p.id)) queue.cancel(jb.id);
    S.updateProject(p.id, { deleted_at: now() });
    return { ok: true };
  });

  // 关键词
  app.post('/api/projects/:id/keywords/plan', async (req) => { const p = own(req); return { job: customerJob(S.flow.keywords(p.id)) }; });
  app.put('/api/projects/:id/keywords', async (req) => {
    const p = own(req);
    const ks = (req.body?.keywords || []).map((k) => ({ text: String(k.text || k).trim(), kind: k.kind === 'broad' ? 'broad' : 'precise' })).filter((k) => k.text).slice(0, 5);
    if (!ks.length) throw bad('至少需要 1 个搜索词');
    S.updateProject(p.id, { keywords: ks });
    return { project: await projectView(S, p.id) };
  });

  // 找对标
  app.post('/api/projects/:id/find', async (req) => {
    const p = own(req);
    // 红狐主通道（抖音）：服务端直连找对标，不要求客户端在线、也不要求扫码登录抖音
    if (!S.useRedfox?.(p.platform || 'douyin') && !bridge.status(p.account_id).online) throw new AppError(ERR.AGENT_OFFLINE, '没有连接到你的电脑客户端：请打开「灵感引擎·短视频版」客户端（需要用你电脑上已登录的抖音去找对标）');
    return { job: customerJob(S.flow.find(p.id, { platformAccountId: req.body?.platformAccountId || null })) };
  });
  /** 冷却卡片上的选择：wait | switch | finishNow */
  app.post('/api/projects/:id/find/choice', async (req) => {
    const p = own(req);
    const job = S.flow.active(p.id, 'find_benchmarks');
    if (!job) throw bad('找对标任务已经结束');
    const c = req.body?.choice;
    if (c === 'wait') { S.setFindProgress(p.id, { autoContinue: true }); return { ok: true }; }
    if (c === 'switch') {
      if (!req.body?.platformAccountId) throw bad('请选择要切换的抖音号');
      queue.patchPayload(job.id, { riskChoice: 'switch', platformAccountId: req.body.platformAccountId }, { runNow: true });
      queue.event(job.id, 'info', '已切换到另一个抖音号继续');
    } else if (c === 'finishNow') {
      queue.patchPayload(job.id, { riskChoice: 'finishNow' }, { runNow: true });
      queue.event(job.id, 'info', '你选择先用已找到的对标往下走');
    } else throw bad('未知选项');
    return { ok: true };
  });
  app.post('/api/projects/:id/find/reply', async (req) => {
    const p = own(req);
    const job = S.flow.active(p.id, 'find_benchmarks');
    if (job) queue.patchPayload(job.id, { userReply: String(req.body?.reply || '') }, { runNow: true });
    else S.flow.find(p.id, { userReply: String(req.body?.reply || '') });
    return { ok: true };
  });
  app.post('/api/projects/:id/benchmarks/manual', async (req) => {
    const p = own(req);
    const url = String(req.body?.url || '');
    let id = url.match(/(?:video\/|modal_id=)(\d{15,20})/)?.[1];
    // 红狐通道开着：分享口令 / v.douyin.com 短链接也认（服务端跟一次跳转拿到作品 ID，不花钱）
    const share = url.match(/https?:\/\/v\.douyin\.com\/[A-Za-z0-9_-]+\/?/)?.[0];
    if (!id && share && S.useRedfox?.('douyin')) id = await resolveDouyinShortLink(share);
    if (!id) throw bad('请粘贴抖音视频的完整链接（包含 /video/ 数字 ID），短链接请先在浏览器打开后复制地址栏');
    const item = { platform: 'douyin', id, url: `https://www.douyin.com/video/${id}`, ...(share ? { shareUrl: share } : {}), type: 'video', title: req.body?.title || '手动添加的对标', stats: {}, manual: true };
    const bid = newId('bm');
    db.run(`INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,platform,item_id) DO NOTHING`, bid, p.id, p.account_id, 'douyin', id, item, 0, '你手动添加的对标', 'candidate', now());
    S.updateProject(p.id, { stage: p.stage === 'keywords' ? 'benchmarks' : p.stage });
    return { project: await projectView(S, p.id) };
  });
  app.post('/api/projects/:id/benchmarks/upload', async (req) => {
    const p = own(req);
    const file = await req.file();
    if (!file) throw bad('请选择视频文件');
    if (!/video\//.test(file.mimetype)) throw bad('只支持视频文件');
    const fields = Object.fromEntries(Object.entries(file.fields).map(([k, v]) => [k, v?.value]));
    if (fields.rights !== 'true') throw bad('请先勾选权利声明');
    const vid = `upload${Date.now()}`;
    const key = `${S.keyPrefix(p.account_id, p.id)}/uploads/${vid}.mp4`;
    await S.storage.put(key, await file.toBuffer());
    recordConsent(db, req, p.account_id, 'rights', RIGHTS_TEXT, key);
    const item = { platform: 'upload', id: vid, url: '', type: 'video', title: fields.title || file.filename, stats: {}, sourceKey: key, manual: true };
    db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', newId('bm'), p.id, p.account_id, 'upload', vid, item, 0, '你上传的对标视频', 'candidate', now());
    S.updateProject(p.id, { stage: p.stage === 'keywords' ? 'benchmarks' : p.stage });
    return { project: await projectView(S, p.id) };
  });
  /** 客户确认要做这条对标 → 下载并看懂原片（不允许系统自动选第 1 条直接花积分） */
  app.post('/api/projects/:id/benchmarks/:bid/analyze', async (req) => {
    const p = own(req);
    if (!['making', 'finalizing', 'done'].includes(p.state)) throw bad('先在确认页点「就按这个做」');
    const bm = db.get('SELECT id, item FROM benchmarks WHERE id=? AND project_id=?', req.params.bid, p.id);
    if (!bm) throw notFound('对标不存在');
    return { job: customerJob(S.flow.analyze(p.id, bm.id)) };
  });


  // 素材
  app.put('/api/projects/:id/product', async (req) => {
    const p = own(req);
    const b = req.body || {};
    const assetIds = (b.assetIds || []).filter((id) => { try { S.asset(id, p.account_id); return true; } catch { return false; } }).slice(0, 8);
    const product = { name: String(b.name || '').slice(0, 40), sellingPoints: String(b.sellingPoints || '').slice(0, 500), immutable: b.immutable || {}, assetIds };
    S.updateProject(p.id, { product });
    if (['ready', 'choosing'].includes(p.state)) S.flow.lookbookIfReady(p.id); // 产品定了：确认页上自动出形象预览（开关打开时）
    // 产品图质量软提醒：不拦截，照常生成
    const tips = [];
    if (assetIds.length && assetIds.length < 3) tips.push('建议再补几个角度（正面、侧面、细节），产品还原会更准');
    return { project: await projectView(S, p.id), tips };
  });
  app.put('/api/projects/:id/person', async (req) => {
    const p = own(req);
    const pid = req.body?.portraitId || null;
    if (pid) { const pr = portraitRow(S, pid); if (!pr || pr.account_id !== p.account_id) throw notFound('人像不存在'); }
    S.updateProject(p.id, { person: { portraitId: pid } });
    return { project: await projectView(S, p.id) };
  });
  app.post('/api/projects/:id/lookbook/confirm', async (req) => {
    const p = own(req);
    if (!p.lookbook?.key) throw bad('还没有定妆图');
    const pending = S.flow.active(p.id, 'lookbook');
    if (pending) queue.cancel(pending.id); // 确认后不再被后台的重新生成覆盖
    S.updateProject(p.id, { lookbook: { ...p.lookbook, status: 'confirmed', confirmedAt: now() } });
    if (!latestScript(S, p.id) && !S.flow.active(p.id, 'write_script')) S.flow.script(p.id);
    return { project: await projectView(S, p.id) };
  });

  // 一段一段做 → 逐段看 → 合成成片
  const readyForPreview = (p) => {
    if (!p.storyboard) throw bad('原视频还没看完');
    if (!['confirmed', 'skipped'].includes(p.lookbook?.status)) throw bad('请先确认形象预览（确认人物和产品长相，避免白花积分）');
    const sc = latestScript(S, p.id);
    if (!sc) throw bad('文案还没改好，请稍等或先点「改写文案」');
    if (sc.lines.some((l) => l.text) && !sc.voice?.lines?.length) throw bad('配音还没好，每段要用新配音对口型，请稍等');
  };
  app.post('/api/projects/:id/render', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    readyForPreview(p);
    return { job: customerJob(S.flow.render(p.id, { force: !!req.body?.force })) };
  });
  const ownSeg = (req, p) => { const seg = segRow(S, req.params.sid); if (!seg || seg.project_id !== p.id) throw notFound('这一段不存在'); return seg; };
  /** 换一版（同段多版之间挑） */
  app.post('/api/projects/:id/segments/:sid/choose', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const seg = ownSeg(req, p);
    const c = db.get("SELECT * FROM candidates WHERE id=? AND segment_id=? AND status='succeeded' AND quality='preview'", req.body?.candidateId, seg.id);
    if (!c) throw bad('这一版不可用');
    const waiting = db.get("SELECT id FROM jobs WHERE type='render_segment' AND status='waiting' AND json_extract(payload,'$.segmentId')=?", seg.id);
    setSeg(S, seg.id, { chosen_candidate_id: c.id, status: 'preview_ready', approved: 0, final_status: null, final_candidate_id: null, error: null });
    if (waiting) queue.resume(waiting.id, { picked: c.id });
    else if (c.voice_hash !== segVoiceHash(latestScript(S, p.id), seg)) S.flow.segmentPost(p.id, seg.id, c.id);
    S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
    return { project: await projectView(S, p.id) };
  });
  /** 确认这一段（approved=true）/ 取消确认 */
  app.post('/api/projects/:id/segments/:sid/approve', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const seg = ownSeg(req, p);
    const ok = req.body?.approved !== false;
    if (ok && (!seg.chosen_candidate_id || seg.status !== 'preview_ready')) throw bad('这一段还没做好');
    setSeg(S, seg.id, { approved: ok ? 1 : 0 });
    S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
    return { project: await projectView(S, p.id) };
  });
  app.post('/api/projects/:id/segments/approve-all', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const n = db.run("UPDATE segments SET approved=1, updated_at=? WHERE project_id=? AND status='preview_ready' AND chosen_candidate_id IS NOT NULL", now(), p.id).changes;
    S.emit(p.account_id, { type: 'segment', projectId: p.id });
    return { approved: n, project: await projectView(S, p.id) };
  });
  /** 单段重做（可写补充要求）：只重做这一段，其他段不动 */
  app.post('/api/projects/:id/segments/:sid/rerender', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const seg = ownSeg(req, p);
    readyForPreview(p);
    setSeg(S, seg.id, { extra_prompt: String(req.body?.extraPrompt || '').slice(0, 300) || null, status: 'rendering', redo: 1, approved: 0, final_status: null, final_candidate_id: null });
    const prev = seg.idx > 0 ? db.get('SELECT c.last_frame_key k FROM segments s JOIN candidates c ON c.id=s.chosen_candidate_id WHERE s.project_id=? AND s.idx=?', p.id, seg.idx - 1)?.k : null;
    return { job: customerJob(S.flow.rerenderSegment(p.id, seg.id, { relayKey: cfg.video.relay ? prev : null })) };
  });
  /** 各段都好了以后：合成成片（后台进行，完成后通知，可以离开页面） */
  app.post('/api/projects/:id/finalize', async (req) => {
    const p = own(req);
    const segs = db.all('SELECT * FROM segments WHERE project_id=? ORDER BY idx', p.id);
    if (!segs.length) throw bad('还没有开始做');
    const pending = segs.filter((x) => x.status !== 'preview_ready');
    if (pending.length) throw bad(`第 ${pending.map((x) => x.idx + 1).join('、')} 段还没好`);
    // D85：音乐要客户决定的（原片音乐分不干净 / 选了上传还没传）先拦下来，不开始合成
    const opts = pickComposeOptions(req.body?.options);
    const plan = musicPlan(p, opts);
    if (plan?.kind === 'ask') throw Object.assign(new AppError(ERR.BAD_INPUT, bgmAskText(plan)), { statusCode: 409, needMusic: true });
    const sc = latestScript(S, p.id);
    if (sc?.lines?.some((l, i) => l.text && !sc.voice?.lines?.some((v) => v.index === i && v.hash === voiceHashOf(l.text, sc.voice)))) S.flow.voice(p.id, { quiet: true });
    S.updateProject(p.id, { state: 'finalizing' });
    return { job: customerJob(S.flow.finalize(p.id, { options: opts })) };
  });


  // 口播
  app.post('/api/projects/:id/script', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    return { job: customerJob(S.flow.script(p.id)) };
  });
  app.patch('/api/projects/:id/script/lines/:idx', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const sc = latestScript(S, p.id);
    if (!sc) throw bad('还没有口播');
    const i = Number(req.params.idx);
    if (!sc.lines[i]) throw bad('句子不存在');
    const text = String(req.body?.text ?? '').trim().slice(0, 200);
    const m = await providers.moderation.checkText(text);
    sc.lines[i] = { ...sc.lines[i], text, edited: true };
    db.run('UPDATE scripts SET lines=? WHERE id=?', sc.lines, sc.id);
    S.emit(p.account_id, { type: 'script', projectId: p.id });
    if (sc.voice?.lines?.length || req.body?.revoice !== false) S.flow.voice(p.id, { quiet: true }); // 改了句子，配音自动跟上（只重配改动的句子）
    return { ok: true, warnings: m.pass ? [] : [`含禁用/敏感词：${[...m.adLaw, ...m.sensitive].join('、')}`], project: await projectView(S, p.id) };
  });
  app.post('/api/projects/:id/script/lines/:idx/rewrite', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const sc = latestScript(S, p.id);
    const l = sc?.lines?.[Number(req.params.idx)];
    if (!l) throw bad('句子不存在');
    billing.beforeSpend(p.account_id, 0.01, '改写一句', { projectId: p.id });
    const r = await S.llm({ job: { account_id: p.account_id, project_id: p.id } }, 'scriptLine', { goal: p.goal, original: l.original, current: l.text, instruction: req.body?.instruction || '', durationSec: l.end - l.start }, { model: cfg.llm.models.script });
    return { text: r?.text || l.text, note: r?.note || '' };
  });
  app.post('/api/projects/:id/voice', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    if (req.body?.voiceId || req.body?.speed) {
      let vid = req.body.voiceId;
      if (vid) { try { vid = validVoiceId(S, p.account_id, vid); } catch (e) { throw bad('这个声音不能用，换一个吧'); } }
      S.patchSettings(p.id, { ...(vid ? { voiceId: vid } : {}), ...(req.body.speed ? { voiceSpeed: Number(req.body.speed) } : {}) });
    }
    return { job: customerJob(S.flow.voice(p.id, {})) };
  });
  /** 换了字幕/角标等选项后重新合成（画面不重做，不额外花视频积分） */
  app.post('/api/projects/:id/compose', async (req) => {
    const p = own(req);
    assertNotFinalizingIn(S, bad, p);
    const opts = pickComposeOptions(req.body?.options);
    const segs = db.all('SELECT final_candidate_id FROM segments WHERE project_id=?', p.id);
    if (!segs.length || segs.some((x) => !x.final_candidate_id)) throw bad('还没有成片画面，请先「合成成片」');
    const fin = S.flow.finalize(p.id, { options: opts });
    return { job: customerJob(fin) };
  });
  /** 客户视角：只返回积分 */
  app.get('/api/projects/:id/cost', async (req) => { const p = own(req); return { credits: billing.projectCredit(p.id) }; });
  app.get('/api/projects/:id/events', async (req) => {
    const p = own(req);
    return { events: db.all("SELECT e.id, e.level, e.message, e.created_at, jb.type job_type FROM job_events e LEFT JOIN jobs jb ON jb.id=e.job_id WHERE e.project_id=? AND e.id>? AND e.level!='progress' ORDER BY e.id DESC LIMIT 200", p.id, Number(req.query.after || 0)).reverse().map((e) => ({ ...e, message: scrub(e.message), jobLabel: JOB_LABELS[e.job_type] })) };
  });

  // —— 素材库 ——
  app.post('/api/assets', async (req) => {
    const a = need(req);
    const parts = req.parts();
    const fields = {};
    const saved = [];
    const consentIds = [];
    const tips = {};
    for await (const part of parts) {
      if (part.type === 'field') { fields[part.fieldname] = part.value; continue; }
      if (fields.rights !== 'true') { await part.toBuffer(); throw bad('请先勾选「我确认这些素材是我本人的，或已获得授权」'); }
      // person=人物照片 product=产品图 selfie=自拍视频 voice=声音样本 material=素材库（图片/视频片段） bgm=音乐
      const kind = ['person', 'product', 'audio', 'bgm', 'voice', 'selfie', 'material', 'scene'].includes(fields.kind) ? fields.kind : 'product';
      if (kind === 'voice' && fields.voiceRights !== 'true') { await part.toBuffer(); throw bad('请先勾选「这是我本人的声音，或已获本人授权」'); }
      const isAudio = /^audio\//.test(part.mimetype) || /\.(wav|mp3|m4a|aac|webm|ogg)$/i.test(part.filename);
      const isVideo = /^video\//.test(part.mimetype);
      const isImage = /^image\/(jpeg|png|webp)$/.test(part.mimetype);
      // 产品可以传视频（D97）：视频本身存成 product_video，系统从里面截几张不同角度的产品图，返回的是这些图
      const okMime = { voice: isAudio, audio: isAudio, bgm: isAudio, selfie: isVideo, material: isImage || isVideo, product: isImage || isVideo }[kind] ?? isImage;
      if (!okMime) { await part.toBuffer(); throw bad({ voice: '声音支持 WAV / MP3 / M4A', selfie: '自拍视频支持 MP4 / MOV', material: '素材支持图片或视频', product: '产品支持图片（JPG / PNG）或视频（MP4 / MOV）' }[kind] || '图片支持 JPG / PNG'); }
      const buf = await part.toBuffer();
      if (buf.length > 600 * 1024 * 1024) throw bad('文件太大了');
      const aid = newId('ast');
      const ext = (part.filename.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin';
      if (kind === 'product' && isVideo) {
        const frames = await productVideoFrames(S, { accountId: a.id, aid, ext, buf, mime: part.mimetype, name: fields.name || part.filename });
        frames.ids.forEach((id) => saved.push(id));
        if (frames.ids.length) tips[frames.ids[0]] = frames.tips;
        consentIds.push(aid);
        continue;
      }
      const key = `acc/${a.id}/assets/${kind}/${aid}.${ext}`;
      await S.storage.put(key, buf, { contentType: part.mimetype });
      let check = { tips: [], info: null };
      if (S.storage.kind === 'local') check = await assetTips(kind, S.storage.pathOf(key), buf.length);
      db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,width,height,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', aid, a.id, kind, fields.name || part.filename, key, part.mimetype, check.info?.width || null, check.info?.height || null, { angle: fields.angle || '', size: buf.length, duration: check.info?.duration || null }, now());
      if (check.tips.length) tips[aid] = check.tips;
      saved.push(aid);
    }
    if (saved.length || consentIds.length) recordConsent(db, req, a.id, fields.kind === 'voice' ? 'voice' : 'rights', fields.kind === 'voice' ? VOICE_RIGHTS_TEXT : RIGHTS_TEXT, [...consentIds, ...saved].join(','));
    return { assets: await Promise.all(saved.map((id) => assetView(S, S.asset(id)))), tips };
  });
  app.get('/api/assets', async (req) => {
    const a = need(req);
    const rows = db.all(`SELECT * FROM assets WHERE account_id=? AND deleted_at IS NULL ${req.query.kind ? 'AND kind=?' : ''} ORDER BY created_at DESC LIMIT 300`, a.id, ...(req.query.kind ? [req.query.kind] : []));
    return { assets: await Promise.all(rows.map((r) => assetView(S, { ...r, meta: j(r.meta, {}) }))) };
  });
  app.delete('/api/assets/:id', async (req) => { const a = need(req); S.asset(req.params.id, a.id); db.run('UPDATE assets SET deleted_at=? WHERE id=?', now(), req.params.id); return { ok: true }; });

  // —— 人像授权 / 虚拟模特 ——
  app.get('/api/portraits', async (req) => {
    const a = need(req);
    return { portraits: await Promise.all(db.all('SELECT id FROM portraits WHERE account_id=? ORDER BY created_at DESC', a.id).map((r) => portraitView(S, r.id))), libraryEnabled: providers.portrait.libraryEnabled };
  });
  app.post('/api/portraits', async (req) => {
    const a = need(req);
    const b = req.body || {};
    const kind = b.kind === 'virtual' ? 'virtual' : 'real';
    const assetIds = (b.assetIds || []).filter((id) => { try { return S.asset(id, a.id).kind === 'person'; } catch { return false; } });
    // 照片和说话视频至少有一样（D95：只传一段说话视频也能当模特）
    if (!assetIds.length && !b.videoAssetId) throw bad('请先上传人物照片（3~4 张）或一段说话视频');
    if (kind === 'real' && !b.consent) throw bad('请先阅读并同意肖像使用授权书');
    if (kind === 'virtual' && !b.aigcDeclared) throw bad('请确认这是 AI 生成/虚拟人像，不是真人照片');
    const consentId = kind === 'real' ? recordConsent(db, req, a.id, 'portrait', PORTRAIT_CONSENT_TEXT, b.name, b.signerName) : recordConsent(db, req, a.id, 'virtual_portrait', '我确认该人像为 AI 生成/虚拟形象，不对应任何真实自然人。', b.name);
    const pid = newId('ptr');
    // 真人：推荐认证（长相最稳定）；也保留「先不认证直接用」（按照片特征生成，长相会有些差别）
    const verify = providers.portrait.libraryEnabled && (kind === 'virtual' || b.verify !== false);
    db.run('INSERT INTO portraits(id,account_id,kind,name,status,asset_ids,consent_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', pid, a.id, kind, String(b.name || (kind === 'real' ? '我的人像' : '虚拟模特')).slice(0, 30), verify ? 'pending' : 'text_only', assetIds, consentId, now(), now());
    if (verify) queue.enqueue({ type: 'portrait', accountId: a.id, payload: { portraitId: pid }, maxAttempts: 2 });
    attachMedia(a, pid, b);
    return { portrait: await portraitView(S, pid), tips: personTips({ photos: assetIds.length }) };
  });
  /** 自拍视频（动作参考）/ 声音样本（声音复刻）；改名、换照片 */
  const attachMedia = (a, pid, b) => {
    const own = (id, kind) => { try { return S.asset(id, a.id).kind === kind ? id : null; } catch { return null; } };
    if (b.videoAssetId !== undefined) {
      const vid = b.videoAssetId ? own(b.videoAssetId, 'selfie') : null;
      db.run('UPDATE portraits SET video_asset_id=?, description=NULL, updated_at=? WHERE id=?', vid, now(), pid);
      if (vid) prepareSelfie(S, vid).catch((e) => app.log.warn?.(e));
    }
    if (b.voiceAssetId) {
      const vid = own(b.voiceAssetId, 'voice');
      if (vid) {
        db.run("UPDATE portraits SET voice_asset_id=?, voice_status='training', updated_at=? WHERE id=?", vid, now(), pid);
        queue.enqueue({ type: 'voice_clone', accountId: a.id, payload: { portraitId: pid }, maxAttempts: 2, idempotencyKey: `clone:${pid}:${vid}` });
      }
    }
  };
  app.patch('/api/portraits/:id', async (req) => {
    const a = need(req);
    const pr = portraitRow(S, req.params.id);
    if (!pr || pr.account_id !== a.id) throw notFound('人物不存在');
    const b = req.body || {};
    if (b.name) db.run('UPDATE portraits SET name=?, updated_at=? WHERE id=?', String(b.name).slice(0, 30), now(), pr.id);
    if (Array.isArray(b.assetIds)) { const ids = b.assetIds.filter((id) => { try { return S.asset(id, a.id).kind === 'person'; } catch { return false; } }); if (ids.length) db.run('UPDATE portraits SET asset_ids=?, description=NULL, updated_at=? WHERE id=?', ids, now(), pr.id); }
    attachMedia(a, pr.id, b);
    return { portrait: await portraitView(S, pr.id), tips: personTips({ photos: portraitRow(S, pr.id).asset_ids.length }) };
  });
  /** 之前没认证的真人人像：补做认证 */
  app.post('/api/portraits/:id/verify', async (req) => {
    const a = need(req);
    const pr = portraitRow(S, req.params.id);
    if (!pr || pr.account_id !== a.id) throw notFound('人像不存在');
    if (!providers.portrait.libraryEnabled) throw bad('人像认证暂未开通，请联系我们');
    if (pr.status === 'active') return { portrait: await portraitView(S, pr.id) };
    // N4：同一个画像已有进行中的认证任务就直接返回，别重复排（每次都会调一次人像库）
    const running = db.get("SELECT id FROM jobs WHERE account_id=? AND type='portrait' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.portraitId')=?", a.id, pr.id);
    if (running) return { portrait: await portraitView(S, pr.id) };
    db.run("UPDATE portraits SET status='pending', error=NULL, updated_at=? WHERE id=?", now(), pr.id);
    queue.enqueue({ type: 'portrait', accountId: a.id, payload: { portraitId: pr.id, verify: true }, maxAttempts: 2, idempotencyKey: `verify:${pr.id}:${now()}` });
    return { portrait: await portraitView(S, pr.id) };
  });
  app.delete('/api/portraits/:id', async (req) => { const a = need(req); const pr = portraitRow(S, req.params.id); if (!pr || pr.account_id !== a.id) throw notFound(); db.run('DELETE FROM portraits WHERE id=?', pr.id); return { ok: true }; });
  // mock 活体认证页（仅 mock 模式）
  app.get('/api/mock/liveness/:sid', async (req, reply) => {
    if (cfg.providerMode !== 'mock') throw notFound();
    providers.portrait.markPassed?.(req.params.sid);
    reply.type('text/html; charset=utf-8');
    return '<meta name="viewport" content="width=device-width"><div style="font-family:system-ui;padding:40px;text-align:center"><h2>✅ 人像认证已通过（模拟）</h2><p>可以关闭本页面，回到工作台。</p></div>';
  });

  // —— 任务 ——
  app.get('/api/jobs/:id', async (req) => {
    const a = need(req);
    const jb = queue.get(req.params.id);
    if (!jb || (jb.account_id !== a.id && a.role !== 'admin')) throw notFound('任务不存在');
    const pub = a.role === 'admin' ? publicJob : customerJob;
    return { job: { ...pub(jb), label: JOB_LABELS[jb.type] }, events: queue.events(jb.id).filter((e) => e.level !== 'progress').map((e) => (a.role === 'admin' ? e : { id: e.id, level: e.level, message: scrub(e.message), created_at: e.created_at })), children: queue.children(jb.id).map(pub) };
  });
  app.post('/api/jobs/:id/cancel', async (req) => { const a = need(req); const jb = queue.get(req.params.id); if (!jb || (jb.account_id !== a.id && a.role !== 'admin')) throw notFound(); return { job: customerJob(queue.cancel(jb.id)) }; });
  app.post('/api/jobs/:id/retry', async (req) => {
    const a = need(req);
    const jb = queue.get(req.params.id);
    if (!jb || (jb.account_id !== a.id && a.role !== 'admin')) throw notFound();
    // L7：客户只能重试「没完成」的；取消掉的只让管理员重试
    if (jb.status === 'cancelled' && a.role !== 'admin') throw bad('这条已经取消了，重新开始一次吧');
    if (!['failed', 'cancelled'].includes(jb.status)) throw bad('这条不用重试');
    return { job: customerJob(queue.retry(jb.id)) };
  });

  // —— 通知 ——
  app.get('/api/notifications', async (req) => { const a = need(req); return { notifications: db.all('SELECT * FROM notifications WHERE account_id=? ORDER BY created_at DESC LIMIT 50', a.id).map((n) => ({ ...n, title: scrub(n.title), body: scrub(n.body) })) }; });
  app.post('/api/notifications/read', async (req) => { const a = need(req); db.run('UPDATE notifications SET read=1 WHERE account_id=?', a.id); return { ok: true }; });

  // —— 客户端（设备、抖音账号）——
  app.get('/api/client', async (req) => { const a = need(req); return bridge.status(a.id); });
  app.post('/api/client/pair-token', async (req) => { const a = need(req); return { token: auth.createSession(a.id, 'agent'), serverUrl: cfg.publicUrl }; });
  app.post('/api/client/accounts', async (req) => {
    const a = need(req);
    const b = req.body || {};
    if (!['list', 'add', 'remove', 'setDefault', 'rename'].includes(b.action)) throw bad('未知操作');
    const timeoutMs = b.action === 'add' ? 10 * 60e3 : 60e3;
    const r = await bridge.call(a.id, 'platform.accounts', { platform: b.platform || 'douyin', action: b.action, accountId: b.accountId, nickname: b.nickname }, { timeoutMs, offlineGraceMs: 3000 });
    return { result: r, client: bridge.status(a.id) };
  });
  app.post('/api/client/login', async (req) => {
    const a = need(req);
    const r = await bridge.call(a.id, 'platform.login', { platform: req.body?.platform || 'douyin', accountId: req.body?.accountId }, { timeoutMs: 10 * 60e3, offlineGraceMs: 3000 });
    return { result: r };
  });

  // —— 验证映射（前端）——
  app.get('/api/interactions', async (req) => { const a = need(req); return { interactions: [...S.interactions.values()].filter((x) => x.accountId === a.id && x.status === 'open').map((x) => publicInteraction(x, S)) }; });
  app.get('/api/interactions/:id/frame', async (req, reply) => {
    const a = need(req);
    const it = S.interaction(req.params.id, a.id);
    if (!it.frame) { reply.status(204); return ''; }
    reply.header('Cache-Control', 'no-store').type('image/jpeg');
    return it.frame;
  });
  app.post('/api/interactions/:id/input', async (req) => {
    const a = need(req);
    const it = S.interaction(req.params.id, a.id);
    const evs = (req.body?.events || []).filter((e) => ['down', 'move', 'up', 'click'].includes(e.type)).slice(0, 200).map((e) => ({ type: e.type, x: Math.max(0, Math.min(1, Number(e.x))), y: Math.max(0, Math.min(1, Number(e.y))) }));
    it.inputs.push(...evs);
    it.waiters.forEach((w) => w()); it.waiters = [];
    return { ok: true };
  });
  app.post('/api/interactions/:id/cancel', async (req) => { const a = need(req); const it = S.interaction(req.params.id, a.id); it.cancelled = true; it.waiters.forEach((w) => w()); return { ok: true }; });
  /**
   * 验证弹窗的出路（补充说明 2 §6，弹窗绝不能困住用户）：
   * finishNow=先用已找到的 N 条；later=稍后再试（进度保留，回来接着找）；switch=换一个号
   */
  app.post('/api/interactions/:id/choice', async (req) => {
    const a = need(req);
    const it = S.interaction(req.params.id, a.id);
    const choice = req.body?.choice;
    if (!['finishNow', 'later', 'switch'].includes(choice)) throw bad('未知选项');
    if (choice === 'switch' && !req.body?.platformAccountId) throw bad('选一个要换的抖音号');
    const job = db.get("SELECT id FROM jobs WHERE account_id=? AND type='find_benchmarks' AND status IN ('running','queued','waiting') ORDER BY created_at DESC LIMIT 1", a.id);
    if (job) queue.patchPayload(job.id, { riskChoice: choice, ...(choice === 'switch' ? { platformAccountId: req.body.platformAccountId } : {}) }, { runNow: true });
    it.cancelled = true; it.waiters.forEach((w) => w());
    S.resolveInteraction(it, false);
    return { ok: true };
  });
  /** 稍后再试之后：接着找 */
  app.post('/api/projects/:id/find/continue', async (req) => {
    const a = need(req);
    const p = S.project(req.params.id, a.id);
    const job = db.get("SELECT id FROM jobs WHERE project_id=? AND type='find_benchmarks' AND status='waiting' ORDER BY created_at DESC LIMIT 1", p.id);
    if (job) { queue.patchPayload(job.id, { riskChoice: null }); queue.resume(job.id); }
    else S.flow.keywords(p.id);
    S.setFindProgress(p.id, { status: 'running', text: '正在为你找爆款' });
    return { ok: true };
  });

  // —— 客户端 Agent 接口 ——
  const agentAuth = (req) => need(req);
  app.post('/api/agent/register', async (req) => { const a = agentAuth(req); const ag = bridge.register(a.id, req.body || {}); return { agentId: ag.id }; });
  app.post('/api/agent/heartbeat', async (req) => { const a = agentAuth(req); bridge.heartbeat(req.body?.agentId, req.body || {}, a.id); return { ok: true }; });
  app.get('/api/agent/commands', async (req) => {
    const a = agentAuth(req);
    const wait = Math.min(30, Number(req.query.wait || 0)) * 1000;
    const t0 = Date.now();
    bridge.heartbeat(req.query.agentId, { platforms: undefined }, a.id);
    for (;;) {
      const cmds = bridge.take(a.id, req.query.agentId, 3);
      if (cmds.length || Date.now() - t0 >= wait) return { commands: cmds };
      await new Promise((r) => { const t = setTimeout(r, Math.min(5000, wait)); bridge.bus.once(`cmd:${a.id}`, () => { clearTimeout(t); r(); }); });
    }
  });
  app.post('/api/agent/commands/:id/progress', async (req) => { const a = agentAuth(req); bridge.progress(req.params.id, req.body || {}, a.id); return { ok: true }; });
  app.post('/api/agent/commands/:id/result', async (req) => { const a = agentAuth(req); bridge.finish(req.params.id, req.body || {}, a.id); return { ok: true }; });
  app.post('/api/agent/upload-urls', async (req) => {
    const a = agentAuth(req);
    const keys = (req.body?.keys || []).slice(0, 50);
    for (const k of keys) if (!String(k).startsWith(`acc/${a.id}/`)) throw bad('非法的上传路径');
    const urls = {};
    for (const k of keys) urls[k] = await S.storage.presignPut(k, 3600);
    return { urls };
  });
  app.post('/api/agent/interactions', async (req) => { const a = agentAuth(req); return publicInteraction(S.createInteraction(a.id, req.body || {})); });
  app.post('/api/agent/interactions/:id/frame', async (req) => {
    const a = agentAuth(req);
    const it = S.interaction(req.params.id, a.id);
    if (Buffer.isBuffer(req.body)) { it.frame = req.body; it.frameAt = now(); if (!it.announcedFrame) { it.announcedFrame = true; S.emit(a.id, { type: 'interaction', interaction: publicInteraction(it) }); } }
    return { ok: true };
  });
  app.get('/api/agent/interactions/:id/input', async (req) => {
    const a = agentAuth(req);
    const it = S.interaction(req.params.id, a.id);
    const wait = Math.min(25, Number(req.query.wait || 0)) * 1000;
    if (!it.inputs.length && !it.cancelled && wait) await new Promise((r) => { const t = setTimeout(r, wait); it.waiters.push(() => { clearTimeout(t); r(); }); });
    const events = it.inputs.splice(0);
    return { events, cancelled: !!it.cancelled };
  });
  app.post('/api/agent/interactions/:id/resolve', async (req) => { const a = agentAuth(req); const it = S.interaction(req.params.id, a.id); S.resolveInteraction(it, !!req.body?.ok); return { ok: true }; });

  // —— 本地存储文件（签名 URL）——
  const fileRoute = async (req, reply) => {
    if (S.storage.kind !== 'local') throw notFound();
    const key = decodeURIComponent(req.params['*']);
    const method = req.method === 'PUT' ? 'PUT' : 'GET';
    if (!S.storage.verify(key, req.query.exp, method, req.query.sig)) throw Object.assign(new AppError('FORBIDDEN', '链接已过期或无效'), { statusCode: 403 });
    if (method === 'PUT') { await S.storage.put(key, req.body); return { ok: true }; }
    const st = S.storage.stat(key);
    if (!st) throw notFound('文件不存在');
    const type = mimeOf(key);
    const range = req.headers.range;
    reply.header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, max-age=3600').type(type);
    if (req.query.download) reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(key.split('/').pop())}`);
    if (range) {
      const m = range.match(/bytes=(\d*)-(\d*)/);
      if (!m || (!m[1] && !m[2])) return reply.status(416).header('Content-Range', `bytes */${st.size}`).send();
      // bytes=-500 表示「最后 500 字节」，不是 0-500
      const suffix = !m[1] && m[2];
      const start = suffix ? Math.max(0, st.size - Number(m[2])) : m[1] ? Number(m[1]) : 0;
      const end = suffix ? st.size - 1 : m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (!(start >= 0) || start > end || start >= st.size) return reply.status(416).header('Content-Range', `bytes */${st.size}`).send();
      reply.status(206).header('Content-Range', `bytes ${start}-${end}/${st.size}`).header('Content-Length', end - start + 1);
      return reply.send(S.storage.stream(key, { start, end }));
    }
    reply.header('Content-Length', st.size);
    return reply.send(S.storage.stream(key));
  };
  app.get('/files/*', fileRoute);
  app.put('/files/*', { bodyLimit: 600 * 1024 * 1024 }, fileRoute);

  // —— 管理后台 ——
  app.get('/api/admin/overview', async (req) => {
    needAdmin(req);
    const day = now() - 86400e3;
    return {
      config: configSummary(cfg),
      jobs: db.all("SELECT status, COUNT(*) n FROM jobs GROUP BY status"),
      jobsToday: db.get('SELECT COUNT(*) n FROM jobs WHERE created_at>?', day).n,
      failedToday: db.get("SELECT COUNT(*) n FROM jobs WHERE status='failed' AND finished_at>?", day).n,
      costToday: db.get('SELECT COALESCE(SUM(cost_yuan),0) y FROM cost_ledger WHERE created_at>?', day).y,
      costTotal: db.get('SELECT COALESCE(SUM(cost_yuan),0) y FROM cost_ledger').y,
      accounts: db.get('SELECT COUNT(*) n FROM accounts').n,
      projects: db.get('SELECT COUNT(*) n FROM projects WHERE deleted_at IS NULL').n,
      agentsOnline: db.get('SELECT COUNT(*) n FROM agents WHERE last_seen>?', now() - 45000).n,
    };
  });
  app.get('/api/admin/jobs', async (req) => {
    needAdmin(req);
    const where = [], args = [];
    if (req.query.status) { where.push('j.status=?'); args.push(req.query.status); }
    if (req.query.type) { where.push('j.type=?'); args.push(req.query.type); }
    const rows = db.all(`SELECT j.*, a.email, a.phone, p.name project_name, (SELECT COALESCE(SUM(cost_yuan),0) FROM cost_ledger c WHERE c.job_id=j.id) cost FROM jobs j LEFT JOIN accounts a ON a.id=j.account_id LEFT JOIN projects p ON p.id=j.project_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY j.created_at DESC LIMIT 300`, ...args);
    return { jobs: rows.map((r) => ({ ...publicJob(r), label: JOB_LABELS[r.type], account: r.email || r.phone, projectName: r.project_name, cost: r.cost })) };
  });
  app.get('/api/admin/jobs/:id', async (req) => { needAdmin(req); const jb = queue.get(req.params.id); if (!jb) throw notFound(); return { job: { ...publicJob(jb), label: JOB_LABELS[jb.type], payload: jb.payload, result: jb.result }, events: queue.events(jb.id), children: queue.children(jb.id).map(publicJob), costs: db.all('SELECT * FROM cost_ledger WHERE job_id=? ORDER BY created_at', jb.id) }; });
  app.get('/api/admin/costs', async (req) => {
    needAdmin(req);
    const days = Math.min(90, Number(req.query.days || 14));
    const since = now() - days * 86400e3;
    return {
      byDay: db.all("SELECT strftime('%Y-%m-%d', created_at/1000, 'unixepoch', 'localtime') day, SUM(cost_yuan) yuan, COUNT(*) n FROM cost_ledger WHERE created_at>? GROUP BY day ORDER BY day", since),
      byProvider: db.all('SELECT provider, kind, SUM(cost_yuan) yuan, COUNT(*) n FROM cost_ledger WHERE created_at>? GROUP BY provider, kind ORDER BY yuan DESC', since),
      byAccount: db.all('SELECT c.account_id, COALESCE(a.email,a.phone) account, SUM(c.cost_yuan) yuan, COUNT(*) n FROM cost_ledger c LEFT JOIN accounts a ON a.id=c.account_id WHERE c.created_at>? GROUP BY c.account_id ORDER BY yuan DESC LIMIT 50', since),
      byProject: db.all('SELECT c.project_id, p.name, SUM(c.cost_yuan) yuan FROM cost_ledger c LEFT JOIN projects p ON p.id=c.project_id WHERE c.created_at>? AND c.project_id IS NOT NULL GROUP BY c.project_id ORDER BY yuan DESC LIMIT 50', since),
    };
  });
  app.get('/api/admin/errors', async (req) => {
    needAdmin(req);
    return {
      grouped: db.all("SELECT type, COALESCE(error_code,'') code, COUNT(*) n, MAX(finished_at) last, MAX(error) sample FROM jobs WHERE status='failed' AND finished_at>? GROUP BY type, code ORDER BY n DESC", now() - 7 * 86400e3),
      recent: db.all("SELECT id, type, error, error_code, finished_at, project_id FROM jobs WHERE status='failed' ORDER BY finished_at DESC LIMIT 50").map((r) => ({ ...r, label: JOB_LABELS[r.type] })),
    };
  });
  app.get('/api/admin/accounts', async (req) => {
    needAdmin(req);
    return { accounts: db.all('SELECT a.*, (SELECT COUNT(*) FROM projects p WHERE p.account_id=a.id AND p.deleted_at IS NULL) projects, (SELECT COALESCE(SUM(cost_yuan),0) FROM cost_ledger c WHERE c.account_id=a.id) cost FROM accounts a ORDER BY created_at DESC LIMIT 500').map((a) => ({ ...publicAccount(a), projects: a.projects, cost: a.cost, disabled: !!a.disabled })) };
  });
  /** 运营后台开通账号：客户不能自己注册，账号由顾问开通（账号、初始密码 ≥8 位、店名、初始积分可选） */
  app.post('/api/admin/accounts', async (req) => {
    const admin = needAdmin(req);
    const b = req.body || {};
    const credits = Math.floor(Number(b.credits) || 0);
    if (credits < 0) throw bad('初始积分不能是负数');
    const a = auth.register({ login: b.login, password: b.password, name: b.name });
    if (credits > 0) billing.grant(a.id, credits, `开通账号（${admin.email || admin.phone}）`);
    const fresh = db.get('SELECT * FROM accounts WHERE id=?', a.id);
    return { account: { ...publicAccount(fresh), projects: 0, cost: 0 } };
  });
  app.post('/api/admin/accounts/:id/credits', async (req) => {
    const admin = needAdmin(req);
    const delta = Number(req.body?.delta);
    if (!Number.isFinite(delta) || !delta) throw bad('请输入积分数量');
    return { balance: billing.grant(req.params.id, delta, req.body?.reason || `管理员调整（${admin.email || admin.phone}）`) };
  });
  app.post('/api/admin/accounts/:id/disable', async (req) => { needAdmin(req); db.run('UPDATE accounts SET disabled=? WHERE id=?', req.body?.disabled ? 1 : 0, req.params.id); return { ok: true }; });
  /** 充值意向（运营后台能看到谁要充值、多少钱、什么时候） */
  app.get('/api/admin/recharge-intents', async (req) => {
    needAdmin(req);
    return { intents: db.all('SELECT r.*, a.name account_name, a.email, a.phone FROM recharge_intents r JOIN accounts a ON a.id=r.account_id ORDER BY r.created_at DESC LIMIT 200') };
  });
  app.post('/api/admin/recharge-intents/:id/done', async (req) => { needAdmin(req); db.run("UPDATE recharge_intents SET status='done' WHERE id=?", req.params.id); return { ok: true }; });
}

function recordConsent(db, req, accountId, kind, text, ref = null, signer = null) {
  const cid = newId('cst');
  db.run('INSERT INTO consents(id,account_id,kind,version,text,signer_name,ip,user_agent,ref,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', cid, accountId, kind, CONSENT_VERSION, text, signer, req.ip, String(req.headers['user-agent'] || '').slice(0, 300), ref, now());
  return cid;
}

async function assetView(S, a) {
  return { id: a.id, kind: a.kind, name: a.name, mime: a.mime, url: await S.url(a.storage_key), meta: a.meta, createdAt: a.created_at };
}

const voiceHashOf = (text, v) => createHash('sha1').update(`${text}|${v?.voiceId}|${v?.speed}`).digest('hex').slice(0, 10);

async function portraitView(S, id) {
  const pr = portraitRow(S, id);
  if (!pr) return null;
  const imgs = [];
  for (const aid of pr.asset_ids) { try { const a = S.asset(aid); imgs.push({ id: aid, url: await S.url(a.storage_key) }); } catch (_) {} }
  const r = S.db.get('SELECT video_asset_id, voice_asset_id, voice_status FROM portraits WHERE id=?', pr.id);
  const media = async (id) => { if (!id) return null; try { const x = S.asset(id); return { id, url: await S.url(x.storage_key), duration: x.meta?.duration || null }; } catch { return null; } };
  // 封面（D96）：有照片用第一张；只传了说话视频就用视频里截的正脸
  let cover = imgs[0]?.url || null;
  if (!cover && r?.video_asset_id) { try { const fk = S.asset(r.video_asset_id).meta?.frameKey; if (fk) cover = await S.url(fk); } catch (_) {} }
  return { id: pr.id, kind: pr.kind, name: pr.name, status: pr.status, verified: pr.status === 'active', images: imgs, cover, verifyUrl: pr.liveness_url, error: scrub(pr.error), createdAt: pr.created_at,
    video: await media(r?.video_asset_id), voice: await media(r?.voice_asset_id), voiceStatus: r?.voice_status || null,
    // 声音：复刻好的优先；没有复刻、有说话视频 → 用视频里的声音（Seed-Audio 照着念）
    voiceId: r?.voice_status === 'ready' ? `clone:${pr.id}` : r?.video_asset_id ? `talk:${pr.id}` : null };
}

/** 作品缩略图：优先成片的封面，其次确认页存下来的封面；外链一律不用（跨域 / 防盗链会裂图） */
async function coverOf(S, { render, item, project }) {
  for (const k of [render?.cover_key, item?.saved?.coverKey]) {
    if (!k) continue;
    try { return await S.url(k); } catch (_) {}
  }
  const c = project?.cover;
  if (c && (c.startsWith('/files/') || c.startsWith('data:'))) return c;
  return null;
}

/** 客户看到的一版视频 */
async function candView(u, c, passScore = 0.75) {
  return {
    id: c.id, quality: c.quality, round: c.round, slot: c.slot, status: c.status,
    // 检查结果（分数、问题）只给后台，不对客户展示（补充说明 2 §0.2、§5.4）
    error: c.status === 'failed' ? customerError(null, c.error) : null,
    videoUrl: await u(c.preview_key || c.lipsync_key || c.video_key), rawUrl: await u(c.video_key), thumbUrl: await u(c.thumb_key), lipsynced: !!c.lipsync_key, createdAt: c.created_at,
    tip: c.status === 'succeeded' ? candTip(c.qc, c.score, passScore) : null,
  };
}

/** 检查意见 → 给客户的一句温和提示（不出分数、不出厂商名、不阻断；没问题就不提示） */
export function candTip(qc, score, passScore = 0.75) {
  if (!qc || typeof qc !== 'object') return null;
  if (!qc.hardFail && (score ?? qc.score ?? 1) >= passScore) return null;
  const items = (Array.isArray(qc.issues) ? qc.issues : []).map((x) => (typeof x === 'string' ? x : x?.issue)).filter(Boolean).map((x) => scrub(x)).filter(Boolean);
  let body = [...new Set(items)].slice(0, 2).join('；') || scrub(qc.summary || '') || '';
  body = body.replace(/[，。；、\s]+$/, '');
  if (body.length > 42) body = body.slice(0, 41) + '…';
  return body ? `这版可能有点小瑕疵：${body}。不满意可以重做这段再抽一版` : '这版可能有点小瑕疵，不满意可以重做这段再抽一版';
}

/** 前端所需的完整项目状态（含签名 URL）；只出现积分与客户能看懂的词 */
/**
 * 变装视频（2026-12-17）：原片换了几套衣服、每套现在穿哪件。不是变装视频返回 null。
 * need = 要穿客户产品的套数（变装前那套不算）；have = 一句话里 @ 的、还能用的产品数。
 */
async function looksView(S, p, u) {
  const looks = p.storyboard?.looks;
  if (!looks?.detected) return null;
  const map = p.look_map?.items || {};
  // 还没对好时给个建议（按 @ 的顺序；变装前那套建议普通衣服），制作页的下拉框先按它填好，客户只补缺的
  const prods = S.mentionedProducts(p);
  const suggest = {};
  if (!p.look_map?.confirmedAt) {
    let k = 0;
    const need = looks.items.filter((x) => x.role !== '变装前').length;
    for (const x of looks.items) {
      if (x.role === '变装前' && prods.length <= need) { suggest[x.id] = 'plain'; continue; }
      suggest[x.id] = prods[k]?.productId || null;
      k++;
    }
  }
  const coverOf = async (snap) => { const aid = snap?.assetIds?.[0]; if (!aid) return null; try { return await u(S.asset(aid, p.account_id).storage_key); } catch { return null; } };
  const items = await Promise.all(looks.items.map(async (x) => {
    const b = map[x.id];
    const snap = b?.kind === 'product' ? S.productSnapshot(p.account_id, b.productId) : null;
    return {
      id: x.id, desc: scrub(x.desc) || `第 ${x.id} 套`, role: x.role, ranges: x.ranges, approx: !!x.approx, seconds: x.seconds,
      thumbUrl: await u(x.thumbKey),
      binding: b?.kind === 'plain' ? { kind: 'plain' } : snap ? { kind: 'product', productId: snap.productId, name: snap.name, coverUrl: await coverOf(snap) } : null,
      suggest: suggest[x.id] || null,
    };
  }));
  return {
    kind: looks.kind, need: looks.items.filter((x) => x.role !== '变装前').length, have: S.mentionedProducts(p).length,
    waiting: !!p.settings.needLooks, confirmed: !!p.look_map?.confirmedAt, locked: !!p.look_map?.lockedAt, source: p.look_map?.source || null,
    sameAll: (() => { const ps = Object.values(map).filter((x) => x.kind === 'product').map((x) => x.productId); return ps.length > 1 && new Set(ps).size === 1; })(),
    items,
  };
}

/**
 * 口播长度适配（2026-12-17）：客户 @ 了自己的口播稿时，告诉他成片会多长、要截还是要续拍。
 * 看原视频之前按 5 字/秒和抖音给的时长估；看完按句级截点；配音好了按真实时长。没有 @文案 返回 null。
 */
function scriptPlanView(S, p) {
  const cs = customScriptOf(S, p);
  const sb = p.storyboard;
  if (!cs && !sb?.timeline?.custom) return null;
  const text = cs?.text || '';
  const lines = splitScript(text);
  const est = estimateSec(lines);
  const bm = p.selected_benchmark_id && S.db.get('SELECT item FROM benchmarks WHERE id=?', p.selected_benchmark_id);
  const origSec = Number(sb?.source?.durationSec) || Number(j(bm?.item, {})?.durationSec) || 0;
  const plan = sb?.timeline || (origSec ? planTimeline({ total: origSec, speechEnd: 0.5 + est, allowCut: true, margin: TIMING.cutMargin }) : null);
  const f = sb?.timeline?.final;
  const tailSec = f ? f.tailSec : plan?.mode === 'extend' ? plan.extendSec : 0;
  return {
    name: cs?.name || '', chars: lines.join('').length, estSec: est, origSec,
    mode: f ? (f.tailSec ? 'extend' : plan?.mode === 'cut' || f.outLen < origSec - TIMING.keepTol ? 'cut' : 'keep') : plan?.mode || 'keep',
    outSec: f ? f.outLen : plan ? (plan.mode === 'cut' ? plan.cutAt : plan.mode === 'extend' ? plan.need : origSec) : null,
    cutAt: plan?.mode === 'cut' ? plan.cutAt : null, tailSec,
    basis: f ? 'voice' : sb?.timeline ? 'analysis' : 'estimate',
    overSec: f?.overSec || Math.max(0, tailSec - TIMING.tailMaxSec),
    warn: (f?.overSec > 0 || tailSec > TIMING.tailMaxSec) ? 'max' : tailSec > TIMING.tailWarnSec ? 'long' : (f?.outLen || plan?.need || 99) < 6 ? 'short' : null,
  };
}

/** 段卡上的角标：这一段穿的是第几套（不是变装视频返回 []） */
function segLooksView(S, p, s) {
  if (!p.storyboard?.looks?.detected || !Array.isArray(s.look_spans)) return [];
  if (noLooks(S, p)) return [];
  return [...new Set(s.look_spans.map((x) => x.look))].map((id) => {
    const b = p.look_map?.items?.[id];
    const snap = b?.kind === 'product' ? S.productSnapshot(p.account_id, b.productId) : null;
    return { id, label: `第 ${id} 套`, name: b?.kind === 'plain' ? '普通衣服' : snap?.name || '' };
  });
}

export async function projectView(S, pid) {
  const { db, billing } = S;
  const p = S.project(pid);
  const u = (k) => S.url(k);
  // 对标卡片只给：封面、点赞、时长、「好上手 / 稍复杂」（不给数字分数）；作者、评论 / 收藏、发布时间、音乐按已存的对标数据透出
  const benchmarks = await Promise.all(db.all("SELECT * FROM benchmarks WHERE project_id=? ORDER BY CASE status WHEN 'selected' THEN 0 ELSE 1 END, rank", pid).map(async (b) => {
    const sc = j(b.scores, {}); const it = j(b.item, {}); const sw = sc.swap ?? sc.replicability ?? 0.6;
    // 原视频存没存好（2026-12-09 决定 4）：none / downloading / ready / failed；手动上传的对标本身已在存储里，直接算 ready
    const sv = it.saved?.key ? it.saved : it.sourceKey ? { key: it.sourceKey, coverKey: it.saved?.coverKey || null } : (it.saved || null);
    const saved = { status: sv?.key ? 'ready' : sv?.failed ? 'failed' : sv?.downloading ? 'downloading' : 'none', url: null, coverUrl: null };
    if (saved.status === 'ready') { try { saved.url = await S.url(sv.key); } catch (_) { saved.status = 'none'; } }
    if (saved.status === 'ready' && sv.coverKey) { try { saved.coverUrl = await S.url(sv.coverKey); } catch (_) {} }
    const comments = Array.isArray(it.commentSample) ? it.commentSample.slice(0, 3) : [];
    return { id: b.id, rank: b.rank, status: b.status, label: sw >= 0.6 ? '好上手' : '稍复杂', reason: scrub(b.reason), saved, outfitHint: outfitHint(it).likely,
      item: { id: it.id, title: it.title || it.desc || '', cover: it.cover, durationSec: it.durationSec, stats: { likes: it.stats?.likes, comments: it.stats?.comments, collects: it.stats?.collects }, author: { nickname: it.author?.nickname || null, followers: it.author?.followers ?? null, avatar: it.author?.avatar || null }, createTime: it.createTime || null, music: it.music?.title ? { title: it.music.title } : null, commentSample: comments, url: it.url } };
  }));
  let storyboard = null;
  if (p.storyboard) {
    const sb = p.storyboard;
    storyboard = { source: { durationSec: sb.source.durationSec, width: sb.source.width, height: sb.source.height, hasAudio: sb.source.hasAudio, url: await u(sb.source.storageKey), cover: await u(sb.source.coverKey) }, transcript: { sentences: sb.transcript?.sentences || [] },
    // 有没有人讲话（只有背景音乐的视频为 false）：前端据此不显示「待配音 / 检查配音」。
    // 旧项目还没有这个字段，按当时的 transcript 现算一次，跟写文案 / 配音用的是同一个判定。
    narration: (() => { const n = narrationOf(sb); return { present: !!n.present, reason: scrub(n.reason) || '' }; })(),
      analysis: sb.analysis,
      shots: await Promise.all(sb.shots.map(async (s) => ({ index: s.index, start: s.start, end: s.end, duration: s.duration, speech: s.speech, vision: s.vision ? { ...s.vision, risk: scrub(s.vision.risk) } : null, keyframeUrls: { first: await u(s.keyframes?.first), mid: await u(s.keyframes?.mid), last: await u(s.keyframes?.last) } }))) };
  }
  const sc = latestScript(S, pid);
  const segments = await Promise.all(db.all('SELECT id FROM segments WHERE project_id=? ORDER BY idx', pid).map(async (r) => {
    const s = segRow(S, r.id);
    const all = candRows(S, s.id);
    const previews = await Promise.all(all.filter((c) => c.quality !== 'final').map((c) => candView(u, c, S.cfg.qc?.passScore)));
    const finals = all.filter((c) => c.quality === 'final');
    const fin = finals.find((c) => c.id === s.final_candidate_id);
    const chosen = all.find((c) => c.id === s.chosen_candidate_id);
    return {
      id: s.id, index: s.idx, start: s.start, end: s.end, duration: s.duration, shotIndexes: s.shot_indexes, status: s.status, approved: !!s.approved,
      view: segmentStatus({ ...s, queued: s.status === 'pending' && !!db.get("SELECT 1 x FROM jobs WHERE project_id=? AND type='render_segment' AND status IN ('queued','running','waiting') AND payload LIKE ? LIMIT 1", pid, `%${s.id}%`) }),
      part: scrub(s.part) || '', purpose: scrub(s.purpose) || '',
      looks: segLooksView(S, p, s),
      kind: s.kind || 'copy',
      finalStatus: s.final_status, chosenId: s.chosen_candidate_id, extraPrompt: s.extra_prompt, error: customerError(null, s.error),
      refunded: Math.round(db.get("SELECT COALESCE(SUM(refunded_credits),0) c FROM cost_ledger WHERE project_id=? AND label LIKE ?", pid, `%第 ${s.idx + 1} 段%`).c), plan: s.contract ? scrub(s.contract.change) : '',
      voiceStale: !!(chosen && chosen.voice_hash && chosen.voice_hash !== segVoiceHash(sc, s)),
      clipUrl: await u(s.clip_key), previews, final: fin ? await candView(u, fin, S.cfg.qc?.passScore) : null, finalRendering: finals.some((c) => ['queued', 'running'].includes(c.status)),
    };
  }));
  const renders = await Promise.all(db.all('SELECT * FROM renders WHERE project_id=? ORDER BY version DESC', pid).map(async (r) => ({ id: r.id, version: r.version, status: r.status, duration: r.duration, error: customerError(null, r.error), aigcId: j(r.aigc)?.ProduceID || null, bgmUsed: j(r.options, {})?.bgmUsed || null, createdAt: r.created_at, videoUrl: await u(r.video_key), downloadUrl: r.video_key ? `${await u(r.video_key)}&download=1` : null, srtUrl: r.srt_key ? `${await u(r.srt_key)}&download=1` : null, scriptUrl: r.script_key ? `${await u(r.script_key)}&download=1` : null, coverUrl: await u(r.cover_key),
    // D98 无字版（口播作品：模型生成的画面不带字，系统加字烧成成片；无字版另外给）+ 字幕花字计划（剪映工程用）
    cleanUrl: j(r.options, {})?.cleanKey ? `/api/projects/${pid}/renders/${r.id}/clean.mp4` : null, hasPlan: !!j(r.options, {})?.planKey })));
  const productAssets = await Promise.all((p.product?.assetIds || []).map(async (id) => { try { const a = S.asset(id, p.account_id); return { id, url: await u(a.storage_key), name: a.name, angle: a.meta?.angle }; } catch { return null; } }));
  const jobs = db.all("SELECT * FROM jobs WHERE project_id=? AND (status IN ('queued','running','waiting') OR (finished_at>? )) ORDER BY created_at DESC LIMIT 40", pid, now() - 3600e3).map((x) => ({ ...customerJob(x), label: JOB_LABELS[x.type] }));
  const person = p.person?.portraitId ? await portraitView(S, p.person.portraitId) : null;
  const fp = p.settings.findProgress;
  return {
    state: p.state, status: workStatus(S, p), failed: failedOf(S, p), paused: !!p.settings.paused, needCredits: !!p.settings.needCredits, briefRaw: p.briefRaw || '', mentions: p.mentions,
    readyCount: segments.filter((x) => x.status === 'preview_ready').length, expiresAt: p.expires_at, startedAt: p.started_at,
    id: p.id, name: p.name, industry: p.industry, goal: p.goal, goalInfo: { short: goalOf(p.goal).short, cta: goalOf(p.goal).cta }, brief: p.brief, platform: p.platform, stage: p.stage, autoMode: !!p.auto_mode,
    findProgress: fp ? { status: fp.status, text: scrub(fp.text), picked: fp.picked || 0, target: fp.target || 5, seen: fp.seen || 0, jobId: fp.jobId, updatedAt: fp.updatedAt, autoContinue: fp.autoContinue, risk: fp.risk ? { ...fp.risk, reason: scrub(fp.risk.reason) } : null } : null, findFeedback: scrub(p.find_feedback), settings: { bgm: p.settings.bgm, subtitles: p.settings.subtitles, voiceId: p.settings.voiceId, voiceSpeed: p.settings.voiceSpeed, extraAll: p.settings.extraAll },
    benchmarks, selectedBenchmarkId: p.selected_benchmark_id, storyboard,
    product: { ...p.product, assets: productAssets.filter(Boolean) }, person,
    looks: await looksView(S, p, u),
    styling: await stylingView(S, p, u),
    scriptPlan: scriptPlanView(S, p),
    textMode: textModeOf(S, p),
    // 背景参考图（没选 = 保留原视频背景）；人物见上面的 person（没选 = 保留原视频里的人）
    sceneKeep: !!p.settings.sceneKeep && !sceneAsset(S, p),
    sceneRef: await (async () => { const a = sceneAsset(S, p); return a ? { assetId: a.assetId, name: a.name, url: await u(a.key), source: p.settings.sceneRef?.source || null } : null; })(),
    lookbook: p.lookbook?.key ? { status: p.lookbook.status, version: p.lookbook.version, hasProduct: p.lookbook.hasProduct, url: await u(p.lookbook.key) } : p.lookbook ? { status: p.lookbook.status } : null,
    segments, script: sc ? { id: sc.id, version: sc.version, lines: sc.lines.map((l, i) => ({ ...l, pendingVoice: !!(l.text && !sc.voice?.lines?.some((v) => v.index === i && v.hash === voiceHashOf(l.text, sc.voice))) })), title: sc.title, hashtags: sc.hashtags, fogg: sc.fogg, checks: { problems: (sc.checks?.problems || []).map((x) => ({ ...x, text: scrub(x.text) })), note: sc.checks?.note }, voiceStale: sc.lines.some((l, i) => l.text && !sc.voice?.lines?.some((v) => v.index === i && v.hash === voiceHashOf(l.text, sc.voice))), voice: sc.voice ? { voiceId: sc.voice.voiceId, speed: sc.voice.speed, at: sc.voice.at, lines: await Promise.all(sc.voice.lines.map(async (v) => ({ index: v.index, start: v.start, duration: v.duration, hash: v.hash, url: await u(v.key) }))) } : null } : null,
    voiceName: (() => { const v = p.settings.voiceId || S.providers.tts.voices?.[0]?.id; if (String(v).startsWith('clone:')) return `${db.get('SELECT name FROM portraits WHERE id=?', v.slice(6))?.name || ''}的声音`; if (String(v).startsWith('talk:')) { const n = db.get('SELECT name FROM portraits WHERE id=?', v.slice(5))?.name || ''; return `${n}的声音${/说话视频/.test(n) ? '' : '（说话视频）'}`; } return (S.providers.tts.voices || []).find((x) => x.id === v)?.name || ''; })(), voiceSpeed: p.settings.voiceSpeed || 1,
    // 口播作品人物自己开口说（不对口型）：配音块上的标签跟着变
    speechByModel: speechByModel(S, p),
    // D85：音乐现在是什么情况（制作页据此显示「要你选一下」和选项）
    music: (() => {
      const plan = musicPlan(p);
      const bg = p.settings.bgm || { mode: 'original' };
      let assetName = null;
      if (bg.assetId) { try { assetName = S.asset(bg.assetId, p.account_id).name; } catch (_) {} }
      return { mode: bg.mode || 'original', acceptResidue: !!bg.acceptResidue, assetId: bg.assetId || null, assetName, plan: plan?.kind || null, whole: !!plan?.whole, residue: !!plan?.residue, canAccept: !!plan?.canAccept, askText: plan?.kind === 'ask' ? bgmAskText(plan) : '' };
    })(),
    renders: renders.map((r) => ({ ...r, localSaved: !!db.get('SELECT local_path FROM renders WHERE id=?', r.id)?.local_path })), jobs, credits: billing.projectCredit(pid), createdAt: p.created_at, updatedAt: p.updated_at,
  };
}

/**
 * 产品视频（D97）：视频存成 product_video 素材；从里面挑几张清楚、角度不同的画面存成普通产品图（meta.fromVideo 记来源）。
 * 生成时产品还是按产品图参考（和以前一样稳），只是多角度的图不用客户自己一张张拍。
 */
export async function productVideoFrames(S, { accountId, aid, ext, buf, mime, name }) {
  const { pickFrames, probe } = await import('@lj/media');
  const key = `acc/${accountId}/assets/product_video/${aid}.${ext}`;
  await S.storage.put(key, buf, { contentType: mime });
  const dir = S.tmpDir('pvideo');
  try {
    const src = join(dir, `src.${ext}`);
    writeFileSync(src, buf);
    let info = null;
    try { info = await probe(src); } catch (_) {}
    S.db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,width,height,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', aid, accountId, 'product_video', name, key, mime, info?.width || null, info?.height || null, { size: buf.length, duration: info?.duration || null }, now());
    let frames;
    try { frames = await pickFrames(src, join(dir, 'frames'), { count: 6, width: 1440 }); }
    catch (e) { throw new AppError(ERR.BAD_INPUT, `这段产品视频没能截出图：${e.message}。换一段光线亮一点的视频，或直接传产品图`); }
    const ids = [];
    for (const f of frames) {
      const fid = newId('ast');
      const fkey = `acc/${accountId}/assets/product/${fid}.jpg`;
      await S.storage.put(fkey, readFileSync(f.file), { contentType: 'image/jpeg' });
      let fi = null;
      try { fi = await probe(f.file); } catch (_) {}
      S.db.run('INSERT INTO assets(id,account_id,kind,name,storage_key,mime,width,height,meta,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', fid, accountId, 'product', `${name}（视频第 ${f.t.toFixed(1)} 秒）`, fkey, 'image/jpeg', fi?.width || null, fi?.height || null, { angle: '', fromVideo: aid, t: Math.round(f.t * 100) / 100 }, now());
      ids.push(fid);
    }
    const tips = [`从视频里截了 ${ids.length} 张不同角度的产品图，不满意的可以删掉`];
    if (info?.duration && info.duration < 5) tips.push(`视频只有 ${Math.round(info.duration)} 秒，绕着产品慢慢转一圈拍 10~30 秒，角度会更全`);
    if (ids.length < 3) tips.push('视频里的角度变化不大，建议转一圈拍，或再补几张侧面、背面、细节图');
    return { ids, tips };
  } finally { S.rmTmp(dir); }
}
