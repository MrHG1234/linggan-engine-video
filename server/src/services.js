// 跨流水线共享的服务：项目读写、事件总线（SSE）、通知、成本记账、模型调用、存储辅助、验证映射、内嵌 mock 客户端。
import { EventEmitter } from 'node:events';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { id as newId, now, j } from './db/index.js';
import { PROMPTS } from './prompts/index.js';
import { AppError, ERR } from '@lj/shared';
import { fetchBuffer } from './providers/http.js';
import { scrub, customerError } from './customer-text.js';
import { parseBrief, briefForModel } from './mentions.js';

/**
 * 对比「上一次的 @」和「这次的 @」，算出确认页删掉 @ 之后要清掉什么（R9-6 M-3）。
 * 只清上一次由 @ 带进来的东西，不动其它来源（老接口 PUT /product、/again 从老作品拷过来的）。
 * 返回补丁：{ product?: {}, person?: null, voiceId?: null }（voiceId 为 null = 删掉，回到默认声音）。
 */
export function briefClearPatch(prevMentions, project, mentions) {
  const prev = prevMentions || {};
  const cur = mentions || {};
  const prevProd = (prev.products || [])[0]?.id || null;
  const prevPer = (prev.persons || [])[0]?.id || null;
  const prevVoice = (prev.voices || [])[0]?.id || null;
  const hasProd = !!(cur.products || []).length;
  const hasPer = !!(cur.persons || []).length;
  const hasVoice = !!(cur.voices || []).length;
  const voiceId = project?.settings?.voiceId || null;
  const out = {};
  if (prevProd && prevProd === project?.product?.productId && !hasProd) out.product = {};
  if (prevPer && prevPer === project?.person?.portraitId && !hasPer) {
    out.person = null;
    if (!hasVoice && (voiceId === `clone:${prevPer}` || voiceId === `talk:${prevPer}`)) out.voiceId = null;
  }
  if (prevVoice && prevVoice === voiceId && !hasVoice) out.voiceId = null;
  return out;
}

/** P0-4：声音必须是系统声音，或自己已就绪、没删的定制声音（四个入口共用） */
export function validVoiceId(S, accountId, id) {
  const db = S.db || S.ctx?.db;
  const vid = String(id || '');
  if (!vid) throw Object.assign(new Error('这个声音不能用，换一个吧'), { code: 'BAD_INPUT', statusCode: 400 });
  // 人物说话视频里的声音（D96）：本账号、有说话视频的人物
  if (vid.startsWith('talk:')) {
    const ok = !!db.get('SELECT id FROM portraits WHERE id=? AND account_id=? AND video_asset_id IS NOT NULL', vid.slice(5), accountId);
    if (!ok) throw Object.assign(new Error('这个声音不能用，换一个吧'), { code: 'BAD_INPUT', statusCode: 400 });
    return vid;
  }
  if (vid.startsWith('clone:')) {
    const ok = !!db.get("SELECT id FROM portraits WHERE id=? AND account_id=? AND voice_status='ready'", vid.slice(6), accountId);
    if (!ok) throw Object.assign(new Error('这个声音不能用，换一个吧'), { code: 'BAD_INPUT', statusCode: 400 });
    return vid;
  }
  if (!(S.providers.tts.voices || []).some((v) => v.id === vid)) throw Object.assign(new Error('这个声音不能用，换一个吧'), { code: 'BAD_INPUT', statusCode: 400 });
  return vid;
}

/**
 * 开工前的配置预检（2026-12-22 评审 P0-1）：只查「配置齐不齐」，绝不发任何外部请求。
 * mock 模式永远通过；真实模式返回缺失项 [{ key, message }]（message 给管理员看，指明缺哪个环境变量）。
 * 客户看不到这里的具体原因：抛 AppError(ERR.PROVIDER_CONFIG) 后由 customerError 换成大白话。
 */
export function providerIssues(cfg = {}, providers = {}) {
  if ((cfg.providerMode || 'mock') === 'mock') return [];
  const out = new Map();
  const need = (v, name, why) => {
    if (v || out.has(name)) return;
    out.set(name, { key: name, message: `缺少环境变量 ${name}（${why}）` });
  };
  const bad = (name, message) => { if (!out.has(name)) out.set(name, { key: name, message }); };

  // 文案 / 看原视频（LLM 与视觉）
  if (cfg.llm?.provider === 'qwen') need(cfg.llm?.apiKey, 'DASHSCOPE_API_KEY', '写文案、看原视频');
  if (cfg.vision?.provider === 'qwen-vl') need(cfg.llm?.apiKey, 'DASHSCOPE_API_KEY', '看原视频');
  if (cfg.vision?.provider === 'doubao-vision') need(cfg.ark?.apiKey, 'ARK_API_KEY', '看原视频');

  // 视频生成引擎
  const videoList = Array.isArray(cfg.video?.providers) ? cfg.video.providers : [];
  if (!videoList.length) bad('VIDEO_PROVIDERS', '没有可用的视频生成服务（VIDEO_PROVIDERS 为空）');
  const engines = new Set([...videoList, ...(cfg.video?.klingEnabled ? ['kling'] : [])]);
  for (const name of engines) {
    if (name === 'seedance') need(cfg.ark?.apiKey, 'ARK_API_KEY', '生成视频画面');
    if (name === 'happywan') {
      need(cfg.video?.happywan?.apiKey, 'DASHSCOPE_API_KEY', '生成视频画面');
      const base = String(cfg.video?.happywan?.baseUrl || '');
      if (!base) bad('DASHSCOPE_HAPPYWAN_BASE_URL', '缺少环境变量 DASHSCOPE_HAPPYWAN_BASE_URL（视频生成需要业务空间专属域名）');
      // HappyWan 必须走业务空间专属域名，公共 dashscope 域名不支持（见 providers/video/happywan.js）
      else if (/^https?:\/\/dashscope\.aliyuncs\.com(\/|$)/i.test(base)) bad('DASHSCOPE_HAPPYWAN_BASE_URL', 'DASHSCOPE_HAPPYWAN_BASE_URL 不能用公共 dashscope 域名，请填业务空间专属域名（形如 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com）');
    }
    if (name === 'kling') {
      need(cfg.video?.kling?.accessKey, 'KLING_ACCESS_KEY', '生成视频画面');
      need(cfg.video?.kling?.secretKey, 'KLING_SECRET_KEY', '生成视频画面');
    }
  }

  // 外部模型要能访问素材：真实模式必须用公网可访问的存储（TOS）
  if (!providers?.storage?.publicForModels) bad('STORAGE_PROVIDER', '真实生成需要公网可访问的素材地址：请配置 STORAGE_PROVIDER=tos');
  if (cfg.storage?.provider === 'tos') {
    need(cfg.volc?.ak, 'VOLC_ACCESS_KEY_ID', '对象存储');
    need(cfg.volc?.sk, 'VOLC_SECRET_ACCESS_KEY', '对象存储');
    need(cfg.storage?.bucket, 'TOS_BUCKET', '对象存储');
  }

  // 识别原视频口播（ASR）
  if (cfg.asr?.provider === 'paraformer') need(cfg.llm?.apiKey, 'DASHSCOPE_API_KEY', '识别原视频口播');
  if (cfg.asr?.provider === 'volc') {
    need(cfg.asr?.volcAppId, 'VOLC_SPEECH_APPID', '识别原视频口播');
    need(cfg.asr?.volcToken, 'VOLC_SPEECH_TOKEN', '识别原视频口播');
  }

  // 配音（TTS）与照参考声音念稿子（Seed-Audio）
  if (cfg.tts?.provider === 'volc') {
    need(cfg.asr?.volcAppId, 'VOLC_SPEECH_APPID', '配音');
    need(cfg.asr?.volcToken, 'VOLC_SPEECH_TOKEN', '配音');
  }
  if (cfg.tts?.provider === 'aliyun') need(cfg.llm?.apiKey, 'DASHSCOPE_API_KEY', '配音');
  if (cfg.tts?.provider && cfg.tts.provider !== 'mock') need(cfg.ark?.apiKey, 'ARK_API_KEY', '照参考声音配音');

  // 对口型
  if (cfg.lipsync?.provider === 'volc-mediakit') need(cfg.mediakit?.apiKey, 'MEDIAKIT_API_KEY', '对口型');

  // 图像（形象预览 / 造型方案）
  if (cfg.image?.provider === 'seedream') need(cfg.ark?.apiKey, 'ARK_API_KEY', '生成形象预览');

  // 人像认证（火山私域人像库）
  if (cfg.portrait?.provider === 'volc' && cfg.portrait?.libraryEnabled) {
    need(cfg.volc?.ak, 'VOLC_ACCESS_KEY_ID', '人像认证');
    need(cfg.volc?.sk, 'VOLC_SECRET_ACCESS_KEY', '人像认证');
  }

  return [...out.values()];
}

export function makeServices({ cfg, db, queue, billing, bridge, providers }) {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  const tmpRoot = join(cfg.dataDir, 'tmp');
  mkdirSync(tmpRoot, { recursive: true });
  const urlCache = new Map();
  let urlCacheOps = 0;

  // 队列事件 → 账号事件总线
  // 推给客户端的事件一律过 scrub（界面用词铁律）
  queue.on('event', (ev) => ev.accountId && bus.emit(`acc:${ev.accountId}`, { type: 'job_event', ...ev, message: scrub(ev.message), data: undefined }));
  queue.on('changed', (job) => job?.account_id && bus.emit(`acc:${job.account_id}`, { type: 'job', job: customerJob(job) }));
  queue.on('progress', (job) => job?.account_id && bus.emit(`acc:${job.account_id}`, { type: 'job', job: customerJob(job) }));
  bridge.bus.on('status', () => {});

  const S = {
    cfg, db, queue, billing, bridge, providers, bus,
    emit(accountId, payload) { if (accountId) bus.emit(`acc:${accountId}`, payload); },

    // —— 项目 ——
    project(id, accountId = null) {
      const p = db.get('SELECT * FROM projects WHERE id=? AND deleted_at IS NULL', id);
      if (!p || (accountId && p.account_id !== accountId)) throw Object.assign(new AppError('NOT_FOUND', '项目不存在'), { statusCode: 404 });
      // brief：给 AI 用的纯文字（N2：不带 @、不带文件名，@场景/@文案/@声音 不进）；briefRaw：带 @ 标记的原文（前端回显 chip）
      return { ...p, briefRaw: p.brief, brief: briefForModel(p.brief), keywords: j(p.keywords, []), keyword_routes: j(p.keyword_routes, []), storyboard: j(p.storyboard), product: j(p.product, {}), person: j(p.person, {}), lookbook: j(p.lookbook, {}), settings: j(p.settings, {}), mentions: j(p.mentions, { products: [], persons: [], voices: [] }), look_map: j(p.look_map, null), styling: j(p.styling, null), find_feedback: p.find_feedback };
    },
    updateProject(id, patch) {
      const cols = Object.keys(patch);
      if (!cols.length) return;
      db.run(`UPDATE projects SET ${cols.map((c) => `${c}=?`).join(', ')}, updated_at=? WHERE id=?`, ...cols.map((c) => patch[c]), now(), id);
      const p = db.get('SELECT account_id FROM projects WHERE id=?', id);
      S.emit(p?.account_id, { type: 'project', projectId: id, fields: cols });
    },
    patchSettings(id, patch) {
      const p = S.project(id);
      const settings = { ...p.settings, ...patch };
      S.updateProject(id, { settings });
      return settings;
    },
    setState(projectId, state) { S.updateProject(projectId, { state }); },
    /** 产品资料快照（作品里用的统一形状）；不是本账号 / 已删除 → null */
    productSnapshot(accountId, productId) {
      const prod = productId && db.get('SELECT * FROM products WHERE id=? AND account_id=? AND deleted_at IS NULL', productId, accountId);
      if (!prod) return null;
      return { productId: prod.id, name: prod.name, sellingPoints: prod.selling_point || '', immutable: { other: prod.immutable || '' }, assetIds: j(prod.asset_ids, []) };
    },
    /** 一句话里按顺序 @ 的产品（还能用的；去重保序） */
    mentionedProducts(project) {
      const p = typeof project === 'string' ? S.project(project) : project;
      const out = [];
      for (const m of p.mentions?.products || []) {
        const snap = S.productSnapshot(p.account_id, m.id);
        if (snap && !out.some((x) => x.productId === snap.productId)) out.push(snap);
      }
      // 老接口（PUT /product、再做一条）直接写的主产品，不在 @ 里也算一个
      if (!out.length && p.product?.productId) { const snap = S.productSnapshot(p.account_id, p.product.productId); if (snap) out.push(snap); }
      return out;
    },
    /**
     * 变装视频：按 @ 的顺序给每一套衣服对上产品（变装前那一套默认保持普通衣服）。
     * 产品不够时不写，返回 null（调用方停下来等客户补）；force=true 时不够的套用最后一个产品补齐（「全部用这一件做」）。
     */
    autoMapLooks(pid, { force = false } = {}) {
      const p = S.project(pid);
      const looks = p.storyboard?.looks;
      if (!looks?.detected) return null;
      const prods = S.mentionedProducts(p);
      const need = looks.items.filter((x) => x.role !== '变装前');
      if (!force && prods.length < need.length) return null;
      if (!prods.length) return null;
      const items = {};
      let k = 0;
      for (const x of looks.items) {
        if (x.role === '变装前' && prods.length <= need.length) { items[x.id] = { kind: 'plain' }; continue; }
        items[x.id] = { kind: 'product', productId: prods[Math.min(k, prods.length - 1)].productId };
        k++;
      }
      return S.setLookMap(pid, items, 'auto');
    },
    /** 写入每套衣服的对位；主产品 = 第 1 个绑定了产品的那一套 */
    setLookMap(pid, items, source) {
      const p = S.project(pid);
      const map = { items, source, confirmedAt: now(), lockedAt: p.look_map?.lockedAt || null };
      const first = Object.keys(items).sort((a, b) => Number(a) - Number(b)).map((k) => items[k]).find((x) => x.kind === 'product');
      const patch = { look_map: map };
      const snap = first && S.productSnapshot(p.account_id, first.productId);
      if (snap) patch.product = snap;
      S.updateProject(pid, patch);
      if (p.settings.needLooks) S.patchSettings(pid, { needLooks: false });
      return map;
    },
    /** 把补充需求里 @ 的产品 / 人物 / 声音落到作品上（替换目标） */
    applyBrief(projectId, raw, { clearMissing = false } = {}) {
      const p = S.project(projectId);
      const prevMentions = p.mentions;
      const { mentions } = parseBrief(raw);
      const patch = { brief: String(raw || '').slice(0, 2000), mentions };
      const prod = mentions.products[0] && S.productSnapshot(p.account_id, mentions.products[0].id);
      if (prod) patch.product = prod;
      const per = mentions.persons[0] && db.get('SELECT id FROM portraits WHERE id=? AND account_id=?', mentions.persons[0].id, p.account_id);
      if (per) patch.person = { portraitId: per.id };
      const settings = { ...p.settings };
      if (mentions.voices[0]) {
        try { settings.voiceId = validVoiceId(S, p.account_id, mentions.voices[0].id); }
        catch (e) { throw Object.assign(new AppError(ERR.BAD_INPUT, '这个声音不能用，换一个吧'), { statusCode: 400 }); }
      }
      else if (per && db.get("SELECT voice_status FROM portraits WHERE id=?", per.id)?.voice_status === 'ready') settings.voiceId = `clone:${per.id}`; // @人物 同时带出他的声音
      // 人物有说话视频、没复刻声音：配音用视频里的声音（Seed-Audio 照着念，D96）；只有照片的照旧默认女声
      else if (per && db.get('SELECT video_asset_id v FROM portraits WHERE id=?', per.id)?.v) settings.voiceId = `talk:${per.id}`;
      // 确认页删掉 @ 就真的去掉上一次 @ 进来的东西（R9-6 M-3；只在开始制作前调用）
      if (clearMissing) {
        const clear = briefClearPatch(prevMentions, p, mentions);
        if ('product' in clear) patch.product = clear.product;
        if ('person' in clear) patch.person = clear.person;
        if (clear.voiceId === null) delete settings.voiceId;
        else if (clear.voiceId) settings.voiceId = clear.voiceId;
      }
      // @场景：单独存 sceneNote（不和客户「说一句」混在 extraAll 里）；没有场景就删掉这个字段
      const sceneNote = (mentions.scenes || []).length
        ? [...new Set(mentions.scenes.map((x) => {
            const as = db.get('SELECT name, meta FROM assets WHERE id=? AND account_id=? AND deleted_at IS NULL', x.id, p.account_id);
            if (!as) return '';
            const d = j(as.meta, {}).desc;
            return d ? `场景换成「${d}」` : '场景用客户选的那张场景图（还没认出来，先按图来）';
          }))].filter(Boolean).join('；')
        : '';
      if (sceneNote) settings.sceneNote = sceneNote; else delete settings.sceneNote;
      // @场景 的那张图同时就是背景参考图（2026-12-17：图直接发给视频模型）；删掉 @ 时只清掉由 @ 带进来的那张，制作页卡片上选的不动
      const sceneAst = (mentions.scenes || []).map((x) => db.get("SELECT id FROM assets WHERE id=? AND account_id=? AND kind='scene' AND deleted_at IS NULL", x.id, p.account_id)).find(Boolean);
      if (sceneAst) settings.sceneRef = { assetId: sceneAst.id, source: 'mention' };
      else if (clearMissing && settings.sceneRef?.source === 'mention') delete settings.sceneRef;
      patch.settings = settings;
      S.updateProject(projectId, patch);
      return mentions;
    },
    /** 一次性（可重复跑）：老作品名是日期 → 改成「产品名 · 日期」 */
    repairWorkNames() {
      let n = 0;
      for (const row of db.all("SELECT id, name, product FROM projects WHERE name LIKE '____/__/__%'")) {
        const prod = j(row.product, {})?.name;
        if (!prod) continue;
        db.run('UPDATE projects SET name=? WHERE id=?', `${prod} · ${row.name.split(' · ')[0]}`.slice(0, 40), row.id);
        n++;
      }
      return n;
    },
    /** 一次性（可重复跑）：把老作品 extraAll 里的「场景换成/场景用」片段摘掉，改放 sceneNote */
    repairSceneNote() {
      let fixed = 0;
      for (const row of db.all('SELECT id, account_id, mentions, settings FROM projects')) {
        const settings = j(row.settings, {});
        const raw = String(settings.extraAll || '');
        if (!raw) continue;
        const parts = raw.split('；');
        const keep = parts.filter((x) => x && !/^场景换成|^场景用/.test(x));
        const scenes = (j(row.mentions, {})?.scenes) || [];
        let note = '';
        for (const x of scenes) {
          const as = db.get('SELECT name, meta FROM assets WHERE id=? AND deleted_at IS NULL', x.id);
          if (!as) continue;
          const d = j(as.meta, {}).desc;
          note = d ? `场景换成「${d}」` : '场景用客户选的那张场景图（还没认出来，先按图来）';
          break;
        }
        if (note) settings.sceneNote = note; else delete settings.sceneNote;
        settings.extraAll = keep.join('；');
        db.run('UPDATE projects SET settings=? WHERE id=?', settings, row.id);
        fixed++;
      }
      return fixed;
    },
    setFindProgress(projectId, patch) {
      const p = S.project(projectId);
      const fp = { ...(p.settings.findProgress || {}), ...patch, updatedAt: now() };
      S.updateProject(projectId, { settings: { ...p.settings, findProgress: fp } });
      S.emit(p.account_id, { type: 'find_progress', projectId, progress: fp });
      return fp;
    },

    // —— 通知 ——
    notify(accountId, { projectId = null, kind = 'info', title, body = '' }) {
      const nid = newId('ntf');
      db.run('INSERT INTO notifications(id,account_id,project_id,kind,title,body,created_at) VALUES(?,?,?,?,?,?,?)', nid, accountId, projectId, kind, title, body, now());
      S.emit(accountId, { type: 'notification', notification: { id: nid, projectId, kind, title: scrub(title), body: scrub(body), createdAt: now(), read: 0 } });
      return nid;
    },

    // —— 成本 ——
    /** 记成本并按规则扣积分；label 是客户在积分明细里看到的说明（不含实现细节） */
    recordCost(ctx, cost, { kind, note, label, reservation, free = false } = {}) {
      if (!cost) return null;
      const r = billing.record({ accountId: ctx?.job?.account_id, projectId: ctx?.job?.project_id, jobId: ctx?.job?.id, provider: cost.provider, model: cost.model, kind, usage: cost.usage || null, costYuan: cost.yuan || 0, note, label, reservation, free });
      if (r.credits > 0 && ctx?.job?.account_id) S.emit(ctx.job.account_id, { type: 'credits', projectId: ctx.job.project_id, delta: -r.credits });
      return r;
    },
    refundCost(ctx, costId, ratio, reason) {
      if (!costId) return 0;
      const back = billing.refund({ costId, ratio, reason });
      if (back > 0 && ctx?.job?.account_id) { S.emit(ctx.job.account_id, { type: 'credits', projectId: ctx.job.project_id, delta: back }); ctx.log?.(`${reason}，已退回 ${Math.round(back)} 积分`); }
      return back;
    },
    /** 预检余额与单条上限（成本元 → 积分） */
    precheck(p, yuan, what) { return billing.beforeSpend(p.account_id, yuan, what, { projectId: p.id }); },

    // —— 模型调用（统一记成本、统一 meta 传给 mock）——
    // free：平台承担（只记成本、不扣客户积分，也不做余额预留），用在确认页这类「还没开始花钱」的环节
    async llm(ctx, promptId, params, { model, json = true, meta = {}, images = [], vision = false, temperature, label, free = false } = {}) {
      const p = PROMPTS[promptId];
      // 2026-12-22：并发调用改为「预检 + 在途预留」，结束（成功记成本或失败）一律释放，避免同时通过预检后一起扣穿余额/单条上限
      let res = null;
      try {
        if (ctx?.job?.account_id && !free) res = billing.reserve(ctx.job.account_id, 0.001, p?.customerLabel || '', { projectId: ctx.job.project_id || null });
        const built = p ? p.build(params) : params;
        const prov = vision ? providers.vision : providers.llm;
        const m = model || (vision ? providers.visionModel : cfg.llm.models.analysis);
        const r = await prov.chat({ task: promptId, system: built.system, user: params.__user || built.user || '', images, json, model: m, meta: { ...params, ...meta }, temperature });
        S.recordCost(ctx, r.cost, { kind: vision ? 'vision' : 'text', note: p?.title || promptId, label: label || p?.customerLabel, reservation: res, free });
        return json ? r.data : r.text;
      } finally {
        res?.release?.(); // 幂等：record 已消耗或调用抛错/recordCost 报错都在这里释放，不留泄漏
      }
    },

    // —— 存储 ——
    storage: providers.storage,
    redfox: providers.redfox?.enabled ? providers.redfox : null,
    /** 抖音找对标 / 下载是否走红狐（服务端直连，不用客户端扫码） */
    useRedfox(platform = 'douyin') { return !!(providers.redfox?.enabled && (platform || 'douyin') === 'douyin'); },
    /** 开工前的配置预检（只查配置，不发外部请求；mock 模式永远通过） */
    providerIssues() { return providerIssues(cfg, providers); },
    // 预签名 URL 稳定化（2026-12-16）：TOS 每次签名都带新的 X-Tos-Date / Signature，
    // 前端轮询 projectView 时 <video src> 每秒都变 → 浏览器重载媒体（播 3 秒自动从头、拖不动）。
    // 同一 (key, expires) 在到期前复用同一个 URL，前端轮询不再重置播放器。
    async url(key, expires) {
      if (!key) return null;
      const exp = Number(expires || cfg.storage.expires) || 7200;
      const cacheId = `${providers.storage.kind}:${exp}:${key}`;
      const nowMs = Date.now();
      const hit = urlCache.get(cacheId);
      if (hit && hit.until > nowMs) return hit.url;
      const url = await providers.storage.presignGet(key, exp);
      // 到期前 10 分钟换新；短 TTL（<20 分钟）取一半有效期，避免缓存立刻过期
      const ttlMs = exp > 1200 ? (exp - 600) * 1000 : exp * 500;
      if (ttlMs > 0) {
        urlCache.set(cacheId, { url, until: nowMs + ttlMs });
        if (urlCache.size > 5000) { const oldest = urlCache.keys().next().value; urlCache.delete(oldest); }
        if (++urlCacheOps % 500 === 0) for (const [k, v] of urlCache) if (v.until <= nowMs) urlCache.delete(k);
      }
      return url;
    },
    /** 给外部模型用的 URL（Seedance 等要求公网可达） */
    async modelUrl(key) {
      if (!providers.storage.publicForModels && cfg.providerMode !== 'mock') throw new AppError(ERR.PROVIDER_CONFIG, '真实模型需要公网可访问的素材地址：请配置 STORAGE_PROVIDER=tos');
      return providers.storage.presignGet(key, 6 * 3600);
    },
    tmpDir(prefix = 'w') { const d = join(tmpRoot, `${prefix}-${randomUUID().slice(0, 8)}`); mkdirSync(d, { recursive: true }); return d; },
    rmTmp(d) { try { rmSync(d, { recursive: true, force: true }); } catch (_) {} },
    async localCopy(key, dir) { const f = join(dir, key.split('/').pop()); await providers.storage.download(key, f); return f; },
    async putBuffer(key, buf) { await providers.storage.put(key, buf); return key; },
    async putFile(key, file) { await providers.storage.put(key, file); return key; },
    async fetchToStorage(url, key) { const buf = await fetchBuffer(url); await providers.storage.put(key, buf); return key; },
    keyPrefix(accountId, projectId) { return `acc/${accountId}/proj/${projectId}`; },
    async dataUrlOfFile(file, { maxEdge = 1280 } = {}) {
      const { toDataUrl } = await import('@lj/media');
      return toDataUrl(file, { maxEdge });
    },
    async dataUrlOfKey(key, dir, { maxEdge = 1280 } = {}) {
      const { toDataUrl } = await import('@lj/media');
      const f = await S.localCopy(key, dir);
      return toDataUrl(f, { maxEdge });
    },

    // —— 资产 ——
    asset(id, accountId) {
      const a = db.get('SELECT * FROM assets WHERE id=? AND deleted_at IS NULL', id);
      if (!a || (accountId && a.account_id !== accountId)) throw Object.assign(new AppError('NOT_FOUND', '素材不存在'), { statusCode: 404 });
      return { ...a, meta: j(a.meta, {}) };
    },

    // —— 验证映射（客户端浏览器 ↔ 前端弹窗）——
    interactions: new Map(),
    /** 同一个抖音号今天弹了几次验证（用于提示「这个号今天用得有点多」） */
    verifyCounts: new Map(),
    createInteraction(accountId, { kind, platform, platformAccountId, clip }) {
      const day = new Date().toDateString();
      const ck = `${accountId}:${platformAccountId || ''}:${day}`;
      S.verifyCounts.set(ck, (S.verifyCounts.get(ck) || 0) + 1);
      // 同一账号同类交互只保留一个
      for (const it of S.interactions.values()) if (it.accountId === accountId && it.status === 'open') { it.status = 'replaced'; it.waiters.forEach((w) => w()); }
      const findJob = db.get("SELECT project_id FROM jobs WHERE account_id=? AND type='find_benchmarks' AND status IN ('running','queued','waiting') ORDER BY created_at DESC LIMIT 1", accountId);
      const it = { id: newId('itx'), accountId, kind, platform, platformAccountId, clip, status: 'open', frame: null, frameAt: 0, inputs: [], waiters: [], createdAt: now(), projectId: findJob?.project_id || null, frequent: S.verifyCounts.get(ck) >= 3 };
      S.interactions.set(it.id, it);
      S.emit(accountId, { type: 'interaction', interaction: publicInteraction(it, S) });
      S.notify(accountId, { kind: kind === 'login' ? 'login' : 'verify', title: kind === 'login' ? '需要扫码登录抖音' : '需要你帮忙验证一下', body: kind === 'login' ? '扫完码会自动继续找对标' : '在弹窗里完成验证，完成后自动继续，进度不会丢' });
      return it;
    },
    interaction(id, accountId) { const it = S.interactions.get(id); if (!it || it.accountId !== accountId) throw Object.assign(new AppError('NOT_FOUND', '验证已结束'), { statusCode: 404 }); return it; },
    resolveInteraction(it, ok) {
      it.status = ok ? 'resolved' : 'failed';
      it.waiters.forEach((w) => w()); it.waiters = [];
      S.emit(it.accountId, { type: 'interaction', interaction: publicInteraction(it, S) });
      setTimeout(() => S.interactions.delete(it.id), 60e3).unref?.();
    },

    // —— 内嵌 mock 客户端（每个账号一个）——
    embedded: new Map(),
    async ensureEmbeddedClient(accountId, auth) {
      if (!cfg.embeddedMockClient || S.embedded.has(accountId)) return;
      S.embedded.set(accountId, 'starting');
      try {
        const token = auth.createSession(accountId, 'agent');
        const { startEmbeddedMockClient } = await import('../../client/src/agent/embedded.js');
        const c = await startEmbeddedMockClient({ serverUrl: `http://127.0.0.1:${S.listenPort || cfg.port}`, token, dataDir: join(cfg.dataDir, 'embedded', accountId), log: () => {} });
        S.embedded.set(accountId, c);
      } catch (e) { S.embedded.delete(accountId); console.error('内嵌 mock 客户端启动失败', e); }
    },
    stop() { for (const c of S.embedded.values()) { if (c?.agent) { c.agent.stop(); c.manager.closeAll(); } } },
  };
  return S;
}

export function publicJob(j0) {
  if (!j0) return null;
  return { id: j0.id, type: j0.type, projectId: j0.project_id, parentId: j0.parent_id, status: j0.status, progress: j0.progress, progressText: j0.progress_text, error: j0.error, errorCode: j0.error_code, waitReason: j0.wait_reason, attempts: j0.attempts, runAfter: j0.run_after, createdAt: j0.created_at, updatedAt: j0.updated_at, finishedAt: j0.finished_at };
}
/** 客户看到的任务（错误和进度文案去掉实现细节） */
export function customerJob(x) {
  const pj = publicJob(x);
  return pj && { ...pj, progressText: scrub(pj.progressText), error: customerError(pj.errorCode, pj.error), waitReason: scrub(pj.waitReason) };
}
export function publicInteraction(it, S = null) {
  let found = 0;
  if (S && it.projectId) { try { found = S.db.get("SELECT COUNT(*) n FROM benchmarks WHERE project_id=? AND status IN ('found','candidate')", it.projectId).n; } catch (_) {} }
  return { projectId: it.projectId || null, found, frequent: !!it.frequent, id: it.id, kind: it.kind, platform: it.platform, platformAccountId: it.platformAccountId, status: it.status, clip: it.clip, createdAt: it.createdAt, hasFrame: !!it.frame };
}
