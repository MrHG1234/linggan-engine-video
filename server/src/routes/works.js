// 一键做爆款（补充说明 2）的接口：注册选行业、@ 提及、我的产品、作品（找爆款 → 用这条做 → 确认要求 → 一段段做 → 边做边改 → 合成成片）、我的作品。
import { id as newId, now, j } from '../db/index.js';
import { AppError, ERR, INDUSTRIES, normalizeIndustries, isRetryableCode } from '@lj/shared';
import { parseBrief, briefForModel, inferGoal, speedDelta } from '../mentions.js';
import { latestScript } from '../pipeline/script.js';
import { segRow, setSeg, segVoiceHash } from '../pipeline/render.js';
import { customerJob, validVoiceId } from '../services.js';
import { customerError } from '../customer-text.js';
import { patchBenchmarkItem } from '../pipeline/fetch-source.js';
import { parseDouyinLink } from '../pipeline/benchmark-link.js';
import { lookImagePlan, MAX_LOOK_IMAGES } from '../pipeline/outfit-whole.js';

const bad = (msg) => new AppError(ERR.BAD_INPUT, msg);
/** 视频类型（P1-6）：'' = 不指定（系统自己判断）；outfit = 卡点变装 / talk = 出镜口播 / voice = 画外旁白（人出镜但不开口）/ product = 商品换物 */
export const VIDEO_TYPES = ['', 'outfit', 'talk', 'voice', 'product'];
export function normalizeVideoType(raw) {
  const v = raw === undefined || raw === null ? '' : String(raw);
  if (!VIDEO_TYPES.includes(v)) throw bad('视频类型不认识，请重新选一下');
  return v;
}
const notFound = (msg = '不存在') => Object.assign(new AppError('NOT_FOUND', msg), { statusCode: 404 });
/** 作品名：优先产品名，其次这句话的前 12 个字，绝不用日期（23 屏的卡上要看得懂） */
function titleOf(raw, m) {
  const prod = m?.products?.[0]?.name;
  if (prod) return prod.slice(0, 24);
  const t = String(raw || '').replace(/@\[[^\]]*\]\([^)]*\)/g, (x) => x.replace(/^@\[/, '').replace(/\]\(.*$/, '')).replace(/\s+/g, ' ').trim();
  return (t.slice(0, 16) || '新作品');
}
/** 公共守卫：合成中 / 有合成任务在跑时，一律 409（works.js 与 index.js 共用） */
export function assertNotFinalizingIn(S, bad, p) {
  if ((p.state || '') === 'finalizing' || S.flow.active(p.id, 'finalize') || S.flow.active(p.id, 'compose')) {
    throw Object.assign(bad('正在合成，合好再改'), { statusCode: 409 });
  }
}
const safeName = (x) => String(x || '成片').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
export const industriesOf = (a) => { const v = j(a?.industry, null); return normalizeIndustries(Array.isArray(v) ? v : a?.industry ? [a.industry] : []); };

/** 一段在客户眼里的状态（补充说明 2 §1.5：好了 / 新出炉 / 制作中 / 还没开始 / 按你的要求重做中 / 等充值后继续） */
export function segmentStatus(s, t = now()) {
  if (s.status === 'preview_ready') return t - (s.updated_at || 0) < 90e3 ? { key: 'new', text: '新出炉' } : { key: 'done', text: '好了' };
  if (s.status === 'waiting_credits') return { key: 'credits', text: '等充值后继续' };
  if (s.status === 'paused') return { key: 'paused', text: '已暂停' };
  if (s.status === 'rendering') return s.redo ? { key: 'redo', text: '按你的要求重做中' } : { key: 'making', text: '制作中' };
  if (s.status === 'failed') return { key: 'failed', text: '没做出来，说一句可以重做' };
  // 已经排上了（有在等的生成任务），只是同时做的段数满了 / 等配音排时间
  if (s.queued) return { key: 'queued', text: s.redo ? '排队重做中 · 前面的段做完就开始' : '排队中 · 前面的段做完就开始' };
  return { key: 'todo', text: s.extra_prompt ? '还没开始 · 会按你的要求做' : '还没开始' };
}

/** 作品在「我的作品」「最近作品」里的状态 */
/**
 * 制作中途没做下去（最近一次 make 失败、且没有在跑的）：给客户看原因，点「继续做 / 重试」走 /resume 重新排
 * @returns {{ error: string, code: string|null, retryable: boolean } | null}
 */
export function failedOf(S, p) {
  if ((p.state || '') !== 'making' || p.settings?.paused || p.settings?.needCredits) return null;
  const last = S.db.get("SELECT status, error, error_code FROM jobs WHERE project_id=? AND type='make' AND parent_id IS NULL ORDER BY created_at DESC LIMIT 1", p.id);
  if (last?.status !== 'failed') return null;
  if (S.db.get("SELECT id FROM jobs WHERE project_id=? AND parent_id IS NULL AND status IN ('queued','running','waiting') LIMIT 1", p.id)) return null;
  return {
    error: customerError(last.error_code, last.error) || '这一步没做成',
    code: last.error_code || null,
    retryable: isRetryableCode(last.error_code),
  };
}

export function workStatus(S, p) {
  const st = p.state || 'choosing';
  if (p.settings?.needCredits) return { key: 'paused', text: '余额不足，充值后继续', credits: true };
  const failed = failedOf(S, p);
  if (failed) return { key: 'failed', text: '没做下去', failed: true, retryable: failed.retryable };
  if (st === 'finding') { const fp = p.settings?.findProgress; return { key: 'making', text: fp?.picked ? `正在找爆款 · 已找到 ${fp.picked} 条` : '正在找爆款' }; }
  if (st === 'choosing') return { key: 'making', text: '等你选爆款' };
  if (st === 'ready') return { key: 'making', text: '等你确认要求' };
  if (st === 'finalizing') return { key: 'making', text: '正在合成成片' };
  if (st === 'done') return { key: 'done', text: '已完成 · 可下载' };
  if (st === 'expired') return { key: 'done', text: '已过期' };
  if (p.settings?.paused) return { key: 'paused', text: '已暂停' };
  if (p.settings?.needLooks) return { key: 'making', text: '等你给每套衣服选产品', looks: true };
  if (p.settings?.needStyling) return { key: 'making', text: '定妆照等你看一下', styling: true }; // 不算暂停：点「继续做」解决不了，要去制作页选
  const segs = S.db.all('SELECT status FROM segments WHERE project_id=?', p.id);
  const ok = segs.filter((x) => x.status === 'preview_ready').length;
  if (segs.length && ok === segs.length) return { key: 'making', text: '每段都好了 · 可以合成成片' };
  return { key: 'making', text: ok ? `制作中 · 第 ${ok} 段好了` : '制作中' };
}

export function registerWorkRoutes(app, { need, own, projectView }) {
  const { cfg, db, queue, providers, services: S, billing } = app.ctx;
  /** 合成中 / 有合成任务在跑：一律 409「正在合成，合好再改」 */
  const assertNotFinalizing = (p) => assertNotFinalizingIn(S, bad, p);
  /** 按新设置重做这几段（和「重做这段」同一条路：每段单独排，接上一段末帧）；正在做的段不动，做完客户可以单独重做 */
  const redoSegments = (p, ids) => {
    let n = 0;
    for (const id of ids) {
      const seg = segRow(S, id);
      if (!seg || ['pending', 'paused', 'waiting_credits', 'rendering'].includes(seg.status)) continue;
      setSeg(S, seg.id, { status: 'rendering', redo: 1, approved: 0, final_status: null, final_candidate_id: null });
      const prev = seg.idx > 0 ? db.get('SELECT c.last_frame_key k FROM segments s JOIN candidates c ON c.id=s.chosen_candidate_id WHERE s.project_id=? AND s.idx=?', p.id, seg.idx - 1)?.k : null;
      S.flow.rerenderSegment(p.id, seg.id, { relayKey: cfg.video.relay ? prev : null });
      S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
      n++;
    }
    return n;
  };

  // —— 注册后第一屏：选行业（只出现一次，之后在「我的行业」改） ——
  app.post('/api/me/onboarding', async (req) => {
    const a = need(req);
    const list = normalizeIndustries((req.body?.industries || []).map((x) => String(x).trim()).filter(Boolean)).slice(0, 10);
    if (!list.length) throw bad('至少选一个行业');
    const settings = { ...j(a.settings, {}), about: String(req.body?.about || '').slice(0, 200), onboarded: true };
    db.run('UPDATE accounts SET industry=?, settings=? WHERE id=?', JSON.stringify(list), settings, a.id);
    return { ok: true, industries: list, about: settings.about };
  });

  // —— @ 选择器：产品 / 人物 / 声音 ——
  const voicesOf = (accountId) => {
    const sys = (providers.tts.voices || []).map((v) => ({ id: v.id, name: v.name, kind: 'system' }));
    const mine = db.all("SELECT id, name FROM portraits WHERE account_id=? AND voice_status='ready'", accountId).map((x) => ({ id: `clone:${x.id}`, name: `${x.name}的声音`, kind: 'clone' }));
    // 有说话视频、没复刻声音的人物：用视频里的声音（Seed-Audio 照着念，D96）
    const talk = db.all("SELECT id, name FROM portraits WHERE account_id=? AND video_asset_id IS NOT NULL AND COALESCE(voice_status,'')!='ready'", accountId).map((x) => ({ id: `talk:${x.id}`, name: `${x.name}的声音${/说话视频/.test(x.name) ? '' : '（说话视频）'}`, kind: 'talk' }));
    return [...mine, ...talk, ...sys];
  };
  app.get('/api/voices', async (req) => { const a = need(req); return { voices: voicesOf(a.id) }; });
  app.get('/api/mentions', async (req) => {
    const a = need(req);
    const q = String(req.query.q || '').trim();
    const hit = (s) => !q || String(s).includes(q);
    const products = db.all('SELECT id, name, asset_ids FROM products WHERE account_id=? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200', a.id).filter((x) => hit(x.name));
    const persons = db.all('SELECT id, name, asset_ids FROM portraits WHERE account_id=? ORDER BY updated_at DESC LIMIT 200', a.id).filter((x) => hit(x.name));
    const thumb = async (ids) => { const id = j(ids, [])[0]; if (!id) return null; try { return await S.url(S.asset(id).storage_key); } catch { return null; } };
    // 人物没有照片（只传了说话视频）：用视频里截的正脸当缩略图（D96）
    const personThumb = async (x) => (await thumb(x.asset_ids)) || await (async () => { const v = db.get('SELECT video_asset_id v FROM portraits WHERE id=?', x.id)?.v; if (!v) return null; try { const fk = S.asset(v).meta?.frameKey; return fk ? await S.url(fk) : null; } catch { return null; } })();
    // @场景：素材库里认过的场景图；@文案：文案库里的稿子
    const scenes = db.all("SELECT id, name, meta, storage_key FROM assets WHERE account_id=? AND kind='scene' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200", a.id).filter((x) => hit(x.name));
    const scripts = db.all('SELECT id, name, text FROM script_lib WHERE account_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200', a.id).filter((x) => hit(x.name));
    return {
      products: await Promise.all(products.slice(0, 30).map(async (x) => ({ id: x.id, name: x.name, thumb: await thumb(x.asset_ids) }))),
      persons: await Promise.all(persons.slice(0, 30).map(async (x) => ({ id: x.id, name: x.name, thumb: await personThumb(x) }))),
      scenes: await Promise.all(scenes.slice(0, 30).map(async (x) => ({ id: x.id, name: x.name, thumb: await S.url(x.storage_key), sub: j(x.meta, {}).desc ? '已认过' : '还没认' }))),
      scripts: scripts.slice(0, 30).map((x) => ({ id: x.id, name: x.name, sub: `${String(x.text).slice(0, 18)}…` })),
      voices: voicesOf(a.id).filter((v) => hit(v.name)).slice(0, 30),
    };
  });

  // —— 场景（素材库 · 场景）与文案库（@文案）——
  app.get('/api/scenes', async (req) => {
    const a = need(req);
    const rows = db.all("SELECT id, name, storage_key, meta, created_at FROM assets WHERE account_id=? AND kind='scene' AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200", a.id);
    return { scenes: await Promise.all(rows.map(async (x) => { const m = j(x.meta, {}); return { id: x.id, name: x.name, url: await S.url(x.storage_key), desc: m.desc || '', recognizing: !!m.recognizing, recognizeError: m.recognizeError || null }; })) };
  });
  /** 上传一张场景图 → 排一个识别任务（扣积分，明细写「识别场景」）；余额不够直接说，不排任务 */
  app.post('/api/scenes/:id/recognize', async (req) => {
    const a = need(req);
    const as = S.asset(req.params.id, a.id);
    if (as.kind !== 'scene') throw bad('不是场景图');
    try { billing.beforeSpend(a.id, 0.02, '识别场景'); }
    catch (e) { db.run('UPDATE assets SET meta=? WHERE id=?', { ...j(as.meta, {}), recognizing: false, recognizeError: 'INSUFFICIENT_CREDITS' }, as.id); throw e; }
    db.run('UPDATE assets SET meta=? WHERE id=?', { ...j(as.meta, {}), recognizing: true, recognizeError: null }, as.id);
    S.flow.recognize(as.id, 'scene');
    return { ok: true };
  });
  app.delete('/api/scenes/:id', async (req) => {
    const a = need(req);
    const as = S.asset(req.params.id, a.id);
    if (as.kind !== 'scene') throw bad('不是场景图');
    db.run('UPDATE assets SET deleted_at=? WHERE id=?', now(), as.id);
    return { ok: true };
  });
  /** 产品识别：对第一张图排一次识别（结果写 assets.meta，11/12 的「AI 认出来的」用它） */
  app.post('/api/products/:id/recognize', async (req) => {
    const a = need(req);
    const prod = db.get('SELECT * FROM products WHERE id=? AND account_id=? AND deleted_at IS NULL', req.params.id, a.id);
    if (!prod) throw notFound('产品不在');
    const ids = (j(prod.asset_ids, []) || []).slice(0, 1);
    if (!ids.length) throw bad('这个产品还没有图');
    try { billing.beforeSpend(a.id, 0.02, '识别产品'); }
    catch (e) {
      for (const id of ids) { const as = S.asset(id, a.id); db.run('UPDATE assets SET meta=? WHERE id=?', { ...j(as.meta, {}), recognizing: false, recognizeError: 'INSUFFICIENT_CREDITS' }, as.id); }
      throw e;
    }
    for (const id of ids) {
      const as = S.asset(id, a.id);
      db.run('UPDATE assets SET meta=? WHERE id=?', { ...j(as.meta, {}), recognizing: true, recognizeError: null }, as.id);
      S.flow.recognize(as.id, 'product');
    }
    return { ok: true, count: ids.length };
  });
  app.get('/api/scripts', async (req) => {
    const a = need(req);
    return { scripts: db.all('SELECT id, name, text, created_at FROM script_lib WHERE account_id=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 200', a.id) };
  });
  app.post('/api/scripts', async (req) => {
    const a = need(req);
    const text = String(req.body?.text || '').trim().slice(0, 2000);
    if (!text) throw bad('把文案写进来');
    const id = newId('sl');
    db.run('INSERT INTO script_lib(id,account_id,name,text,created_at) VALUES(?,?,?,?,?)', id, a.id, String(req.body?.name || '').trim().slice(0, 40) || `文案 ${new Date().toLocaleDateString('zh-CN')}`, text, now());
    return { id };
  });
  app.delete('/api/scripts/:id', async (req) => {
    const a = need(req);
    db.run('UPDATE script_lib SET deleted_at=? WHERE id=? AND account_id=?', now(), req.params.id, a.id);
    return { ok: true };
  });

  // —— 我的产品 ——
  const productView = async (x) => ({
    ...(() => { const ids = j(x.asset_ids, []); const first = ids.length ? db.get('SELECT meta FROM assets WHERE id=?', ids[0]) : null; const m = j(first?.meta, {}); return { recognizing: !!m.recognizing, category: m.category || '', attrs: m.attrs || [], desc: m.desc || '', recognizeError: m.recognizeError || null }; })(),
    texture: x.texture || '', filledAt: x.filled_at || null,
    id: x.id, name: x.name, sellingPoint: x.selling_point || '', immutable: x.immutable || '', images: await Promise.all(j(x.asset_ids, []).map(async (id) => { try { return { id, url: await S.url(S.asset(id).storage_key) }; } catch { return null; } })).then((l) => l.filter(Boolean)), updatedAt: x.updated_at });
  const productBody = (a, b) => {
    const assetIds = (b.assetIds || []).filter((id) => { try { S.asset(id, a.id); return true; } catch { return false; } }).slice(0, 8);
    const name = String(b.name || '').trim().slice(0, 40);
    if (!name) throw bad('给产品起个名字');
    return { name, selling_point: String(b.sellingPoint || '').slice(0, 200), immutable: String(b.immutable || '').slice(0, 200), asset_ids: assetIds };
  };
  /** 11/12 产品引导：把「质感 / 卖点 / 不能变的地方」写回产品（AI 认出来的 attrs 留在素材上） */
  app.patch('/api/products/:id/guide', async (req) => {
    const a = need(req);
    const prod = db.get('SELECT * FROM products WHERE id=? AND account_id=? AND deleted_at IS NULL', req.params.id, a.id);
    if (!prod) throw notFound('产品不在');
    const b = req.body || {};
    const clip = (x, n) => String(x || '').slice(0, n);
    db.run('UPDATE products SET texture=?, selling_point=?, immutable=?, filled_at=?, updated_at=? WHERE id=?',
      clip(b.texture, 200), clip(b.sellingPoint, 200), clip(b.immutable, 200), now(), now(), prod.id);
    return { product: await productView(db.get('SELECT * FROM products WHERE id=?', prod.id)) };
  });
  app.get('/api/products', async (req) => { const a = need(req); return { products: await Promise.all(db.all('SELECT * FROM products WHERE account_id=? AND deleted_at IS NULL ORDER BY updated_at DESC', a.id).map(productView)) }; });
  app.post('/api/products', async (req) => {
    const a = need(req);
    const b = productBody(a, req.body || {});
    const pid = newId('prd');
    db.run('INSERT INTO products(id,account_id,name,selling_point,immutable,asset_ids,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)', pid, a.id, b.name, b.selling_point, b.immutable, b.asset_ids, now(), now());
    return { product: await productView(db.get('SELECT * FROM products WHERE id=?', pid)), tips: productTips(b) };
  });
  app.put('/api/products/:id', async (req) => {
    const a = need(req);
    const x = db.get('SELECT * FROM products WHERE id=? AND account_id=? AND deleted_at IS NULL', req.params.id, a.id);
    if (!x) throw notFound('产品不存在');
    const b = productBody(a, req.body || {});
    db.run('UPDATE products SET name=?, selling_point=?, immutable=?, asset_ids=?, updated_at=? WHERE id=?', b.name, b.selling_point, b.immutable, b.asset_ids, now(), x.id);
    return { product: await productView(db.get('SELECT * FROM products WHERE id=?', x.id)), tips: productTips(b) };
  });
  app.delete('/api/products/:id', async (req) => { const a = need(req); db.run('UPDATE products SET deleted_at=? WHERE id=? AND account_id=?', now(), req.params.id, a.id); return { ok: true }; });

  /** 建一条作品（字段与 POST /api/works 一致）：只写库 + 应用补充需求，不排任务、不扣费 */
  const createWork = (a, raw) => {
    const inds = industriesOf(a);
    if (!inds.length) throw bad('先告诉我们你做哪一行');
    const rawStr = String(raw || '').slice(0, 2000);
    const { text } = parseBrief(rawStr);
    const pid = newId('prj');
    const about = j(a.settings, {}).about || '';
    db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,product,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      pid, a.id, '新作品', inds.join('、'), inferGoal(text), rawStr, 'douyin', 'keywords', 1, { bgm: { mode: 'original' }, subtitles: true, about }, {}, 'finding', now(), now());
    const m = S.applyBrief(pid, rawStr, { clearMissing: true });
    db.run('UPDATE projects SET name=? WHERE id=?', titleOf(rawStr, m), pid);
    return pid;
  };

  // —— 一键做爆款：点了主按钮才开始找（绝不提前偷偷开始） ——
  app.post('/api/works', async (req) => {
    const a = need(req);
    const inds = industriesOf(a);
    if (!inds.length) throw bad('先告诉我们你做哪一行');
    const raw = String(req.body?.brief || '').slice(0, 2000);
    const { mentions: m0 } = parseBrief(raw);
    // 先校验 @ 的声音再建作品（失败什么都不写，不留半截「新作品」）
    if (m0.voices[0]) { try { validVoiceId(S, a.id, m0.voices[0].id); } catch (_) { throw bad('这个声音不能用，换一个吧'); } }
    const pid = createWork(a, raw);
    S.setFindProgress(pid, { status: 'queued', text: '正在为你找爆款', picked: 0, target: 5 });
    S.flow.keywords(pid);
    return { project: await projectView(S, pid) };
  });
  /**
   * 粘贴抖音链接直接开做（P1-5）：新建一条作品并选中这条链接（停在确认页 ready），
   * 不排找爆款、不扣费（看原视频等确认后点「就按这个做」才开始）。
   */
  app.post('/api/works/from-link', async (req) => {
    const a = need(req);
    const { id, url, shareUrl } = await parseDouyinLink(S, req.body?.url);
    const pid = createWork(a, '');
    const item = { platform: 'douyin', id, url, ...(shareUrl ? { shareUrl } : {}), type: 'video', title: '手动添加的对标', stats: {}, manual: true };
    const bid = newId('bm');
    db.tx(() => {
      db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)', bid, pid, a.id, 'douyin', id, item, 0, '你手动添加的对标', 'selected', now());
      S.updateProject(pid, { selected_benchmark_id: bid, stage: 'benchmarks', state: 'ready' });
    });
    return { project: await projectView(S, pid) };
  });
  /** 换一批 */
  app.post('/api/projects/:id/refind', async (req) => {
    const p = own(req);
    db.run("DELETE FROM benchmarks WHERE project_id=? AND status IN ('candidate','found')", p.id);
    S.updateProject(p.id, { state: 'finding' });
    S.setFindProgress(p.id, { status: 'queued', text: '正在为你找爆款', picked: 0, target: 5, risk: null });
    S.flow.keywords(p.id);
    return { project: await projectView(S, p.id) };
  });
  /**
   * 用这条做：只记下选中的对标，进入「确认/微调要求」短页（2026-12-08 拍板 P4）。
   * 确认之前不排任何任务、不花一分钱（看原视频、文案、配音、生图都在「就按这个做」之后）。
   */
  app.post('/api/projects/:id/use', async (req) => {
    const p = own(req);
    const bm = db.get('SELECT id, item_id FROM benchmarks WHERE id=? AND project_id=?', req.body?.benchmarkId, p.id);
    if (!bm) throw notFound('这条视频不在结果里');
    const st = p.state || 'choosing';
    if (!['finding', 'choosing', 'ready'].includes(st)) throw bad('这条作品已经开始制作了，可以「再做一条」');
    // 找爆款进行中就选：先把找爆款停掉（同时尽力释放客户端「同一个抖音号只允许一个找对标会话」的锁）
    if (st === 'finding') S.flow.stopFind(p.id);
    // 换了另一条对标：之前那条的分镜不再适用，清掉（确认后重新看原视频）
    const keepStoryboard = p.storyboard && String(p.storyboard.source?.itemId || '') === String(bm.item_id);
    db.tx(() => {
      db.run("UPDATE benchmarks SET status=CASE WHEN id=? THEN 'selected' ELSE 'candidate' END WHERE project_id=?", bm.id, p.id);
      S.updateProject(p.id, { selected_benchmark_id: bm.id, stage: 'benchmarks', state: 'ready', ...(keepStoryboard ? {} : { storyboard: null }) });
    });
    // 找爆款被打断：把进度收尾成「已结束」，客户「换一条」回来时列表和按钮都正常
    if (st === 'finding') {
      const n = db.get("SELECT COUNT(*) n FROM benchmarks WHERE project_id=? AND status IN ('found','candidate','selected')", p.id).n;
      S.setFindProgress(p.id, { status: 'done', text: `给你找到 ${n} 条同行爆款，挑一条喜欢的`, picked: n, risk: null });
    }
    return { project: await projectView(S, p.id) };
  });
  /**
   * 进入确认要求页（09b）时把这条原视频存下来（2026-12-09 19:19 更正：详情页不下载）。
   * 幂等：已存好直接返回 ready；正在下就返回 downloading；不扣积分、不调 AI。
   */
  /**
   * 列表/详情页调用：把还没存到本地的对标原视频补进后台预取队列（幂等，不扣积分、不调 AI）。
   * 新找到的对标由找爆款任务落库后自动排；这里兜底老作品和上次失败后重新打开列表的情况。
   */
  app.post('/api/projects/:id/benchmarks/prefetch', async (req) => {
    const p = own(req);
    const queued = S.flow.prefetchMissing?.(p.id) || 0;
    return { queued };
  });
  app.post('/api/projects/:id/benchmarks/:bid/fetch-source', async (req) => {
    const p = own(req);
    const bm = db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=?', req.params.bid, p.id);
    if (!bm) throw notFound('这条视频不在结果里');
    // L5：只有确认页（ready + selected）才允许预下载
    if (p.state !== 'ready' || bm.status !== 'selected') throw bad('先选好用哪一条，再存原视频');
    const item = j(bm.item, {});
    // D100：原视频已经存好（后台预取过 / 手动上传的）→ 直接排上识别视频类型（幂等，不扣积分）
    if (item.saved?.key || item.sourceKey) { S.flow.detectVideoType?.(p.id, bm.id); return { saved: { status: 'ready' } }; }
    const job = S.flow.activeBenchmark?.(p.id, ['fetch_source', 'prefetch_benchmark'], bm.id);
    if (job) return { saved: { status: 'downloading' } };
    if ((item.saved?.tries || 0) >= 3) return { saved: { status: 'failed' } };
    patchBenchmarkItem(S, bm.id, (cur) => (cur.saved?.key ? null : { ...cur, saved: { downloading: true, at: now(), tries: (cur.saved?.tries || 0) } }));
    S.flow.fetchSource(p.id, bm.id);
    return { saved: { status: 'downloading' } };
  });
  /** 换一条：从确认页退回爆款列表（这时还没花钱，没有副作用）；刚排上的下载随手取消 */
  app.post('/api/projects/:id/unuse', async (req) => {
    const p = own(req);
    if (p.state !== 'ready') throw bad('这条作品已经开始制作了，不能换一条了');
    const job = S.flow.active(p.id, 'fetch_source');
    if (job) { try { queue.cancel(job.id); } catch (_) {} }
    db.tx(() => {
      db.run("UPDATE benchmarks SET status='candidate' WHERE project_id=? AND status='selected'", p.id);
      S.updateProject(p.id, { state: 'choosing', selected_benchmark_id: null });
    });
    return { project: await projectView(S, p.id) };
  });
  /**
   * 导出剪映工程（D98）：无字版 + 字幕花字计划 → 剪映草稿（每条字 / 花字 / 标签 / 箭头 / 彩带都是能改的层），打成 zip。
   * root = 客户电脑上剪映的「草稿位置」（剪映 → 设置 → 草稿位置）：草稿里的素材路径要写成那下面的路径，剪映才找得到。
   */
  app.get('/api/projects/:id/jianying.zip', async (req, reply) => {
    const p = own(req);
    const root = String(req.query.root || '').trim();
    if (!root || root.length > 300 || /[\r\n"<>|?*]/.test(root)) throw bad('先填剪映的「草稿位置」（剪映 → 设置 → 草稿位置，复制那一串路径）');
    const rows = db.all("SELECT * FROM renders WHERE project_id=? AND status='succeeded' ORDER BY version DESC", p.id);
    const r = rows.find((x) => (req.query.render ? x.id === req.query.render : true) && j(x.options, {})?.planKey && j(x.options, {})?.cleanKey);
    if (!r) throw notFound('这条成片没有无字版和字幕花字计划，导不了剪映工程（口播作品重新合成一次就有）');
    const o = j(r.options, {});
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { spawn } = await import('node:child_process');
    const dir = S.tmpDir('jianying');
    try {
      const video = await S.localCopy(o.cleanKey, dir);
      const plan = JSON.parse(readFileSync(await S.localCopy(o.planKey, dir), 'utf8'));
      // 标签小图标：产品第一张图裁成方块（和合成时一样）
      const aid = p.product?.assetIds?.[0];
      if (aid && plan.items.some((x) => x.type === 'label' && x.icon)) {
        try {
          const { ffmpeg } = await import('@lj/media');
          const icon = join(dir, 'label_icon.png');
          await ffmpeg(['-i', await S.localCopy(S.asset(aid, p.account_id).storage_key, dir), '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=160:160", icon]);
          for (const x of plan.items) if (x.icon) x.icon.file = icon;
        } catch (_) { for (const x of plan.items) delete x.icon; }
      } else for (const x of plan.items) delete x.icon;
      const planFile = join(dir, 'plan.json');
      writeFileSync(planFile, JSON.stringify(plan));
      const name = `${safeName(p.name).slice(0, 40)}（灵感引擎 v${r.version}）`;
      const out = join(dir, 'jianying.zip');
      const { fileURLToPath } = await import('node:url');
      const here = join(fileURLToPath(import.meta.url), '..');
      const script = join(here, '..', '..', 'tools', 'jianying', 'make_draft.py');
      const fx = join(here, '..', '..', 'assets', 'overlay');
      const args = [script, '--plan', planFile, '--video', video, '--fx-dir', fx, '--name', name, '--root', root, '--work', join(dir, 'work'), '--out', out];
      const res = await new Promise((resolve) => {
        const c = spawn(cfg.jianying?.python || 'python3', args, { env: { ...process.env, PYTHONIOENCODING: 'utf-8' }, windowsHide: true });
        let so = '', se = '';
        c.stdout.on('data', (d) => { so += d; }); c.stderr.on('data', (d) => { se += d; });
        const t = setTimeout(() => c.kill('SIGKILL'), 180e3);
        c.on('error', (e) => { clearTimeout(t); resolve({ code: -1, so, se: String(e.message) }); });
        c.on('close', (code) => { clearTimeout(t); resolve({ code, so, se }); });
      });
      if (res.code !== 0) { req.log?.warn?.({ se: res.se.slice(-1500) }, 'jianying export failed'); throw new AppError(ERR.PROVIDER_ERROR, '剪映工程没生成出来，稍后再试或联系我们'); }
      const buf = readFileSync(out);
      reply.header('content-type', 'application/zip');
      reply.header('content-disposition', `attachment; filename="jianying.zip"; filename*=UTF-8''${encodeURIComponent(name)}.zip`);
      return reply.send(buf);
    } finally { S.rmTmp(dir); }
  });
  /** 无字版下载（D98）：从存储拉下来再发给浏览器（TOS 预签名地址后面加 &download=1 会签名不对，12-20 线上打不开） */
  app.get('/api/projects/:id/renders/:rid/clean.mp4', async (req, reply) => {
    const p = own(req);
    const r = db.get("SELECT * FROM renders WHERE id=? AND project_id=? AND status='succeeded'", req.params.rid, p.id);
    const key = r ? j(r.options, {})?.cleanKey : null;
    if (!key) throw notFound('这条成片没有无字版');
    const { createReadStream } = await import('node:fs');
    const dir = S.tmpDir('clean');
    const file = await S.localCopy(key, dir);
    const st = createReadStream(file);
    st.on('close', () => S.rmTmp(dir));
    reply.header('content-type', 'video/mp4');
    reply.header('content-disposition', `attachment; filename="clean.mp4"; filename*=UTF-8''${encodeURIComponent(`${safeName(p.name)}-无字版`)}.mp4`);
    return reply.send(st);
  });
  /** 成片打包下载（22 屏）：视频 + 封面 + 标题和话题，一个 zip */
  app.get('/api/projects/:id/download.zip', async (req, reply) => {
    const p = own(req);
    const r = db.get("SELECT * FROM renders WHERE project_id=? AND status='succeeded' ORDER BY version DESC LIMIT 1", p.id);
    if (!r || !r.video_key) throw notFound('这条还没有可下载的成片');
    const { readFileSync } = await import('node:fs');
    // M8：先按存储里的大小判断，超 200MB 直接拒，别先整读进内存
    const sizeOf = async (k) => { try { const st = await S.storage.stat?.(k); return st?.size || 0; } catch (_) { return 0; } };
    const rough = (await sizeOf(r.video_key)) + (r.cover_key ? await sizeOf(r.cover_key) : 0);
    if (rough > 200 * 1024 * 1024) throw bad('这条成片太大了，先单独下载视频吧（打包下载限 200MB）');
    const dir = S.tmpDir('zip');
    const entries = [];
    try {
      const vfile = await S.localCopy(r.video_key, dir);
      entries.push({ name: `${safeName(p.name)}.mp4`, data: readFileSync(vfile) });
      if (r.cover_key) { try { entries.push({ name: '封面.jpg', data: readFileSync(await S.localCopy(r.cover_key, dir)) }); } catch (_) {} }
      if (r.srt_key) { try { entries.push({ name: '字幕.srt', data: readFileSync(await S.localCopy(r.srt_key, dir)) }); } catch (_) {} }
      const sc = latestScript(S, p.id);
      const title = sc?.title ? `${sc.title} ${(sc.hashtags || []).join(' ')}`.trim() : p.name;
      entries.push({ name: '标题和话题.txt', data: Buffer.from(title, 'utf8') });
      const { zipStore } = await import('../lib/zip.js');
      const total = entries.reduce((n, e) => n + e.data.length, 0);
      if (total > 200 * 1024 * 1024) throw bad('这条成片太大了，先单独下载视频吧（打包下载限 200MB）');
      const buf = zipStore(entries);
      reply.header('content-type', 'application/zip');
      reply.header('content-disposition', `attachment; filename="${safeName(p.name).replace(/[^\x20-\x7e]/g, '_')}.zip"; filename*=UTF-8''${encodeURIComponent(safeName(p.name))}.zip`);
      return reply.send(buf);
    } finally { S.rmTmp(dir); }
  });
  /** 22 屏：改发布标题（成片页直接改，不用重做） */
  app.patch('/api/projects/:id/script/title', async (req) => {
    const p = own(req);
    const sc = latestScript(S, p.id);
    if (!sc) throw bad('还没有文案');
    const title = String(req.body?.title || '').slice(0, 60);
    const hashtags = Array.isArray(req.body?.hashtags) ? req.body.hashtags.map((x) => String(x).slice(0, 20)).slice(0, 6) : sc.hashtags;
    db.run('UPDATE scripts SET title=?, hashtags=? WHERE id=?', title, JSON.stringify(hashtags || []), sc.id);
    return { project: await projectView(S, p.id) };
  });
  /** 22 屏：只改音乐（不动画面、不重做分段），改完重新合成 */
  app.post('/api/projects/:id/bgm', async (req, reply) => {
    const p = own(req);
    const mode = String(req.body?.mode || '');
    if (!['original', 'none', 'licensed', 'upload'].includes(mode)) throw bad('不认识的音乐选项');
    const assetId = req.body?.assetId;
    if (mode === 'upload' && !assetId) throw bad('先上传一段音乐');
    if (assetId) { try { if (S.asset(assetId, p.account_id).kind !== 'bgm') throw new Error('kind'); } catch (_) { throw notFound('这段音乐不在你的素材里'); } }
    // 正在合成的等它合完（不改状态、不排重复任务）
    const busy = S.flow.active(p.id, 'finalize') || S.flow.active(p.id, 'compose');
    if (busy) throw Object.assign(bad('正在合成，合好再换音乐'), { statusCode: 409 });
    // D85：制作中也能选音乐（只记下来，点「合成成片」时用）；已出片的换音乐 = 只换音乐重新合成
    const bgm = { mode, ...(assetId ? { assetId } : {}), ...(mode === 'original' && req.body?.acceptResidue ? { acceptResidue: true } : {}) };
    S.patchSettings(p.id, { bgm });
    if ((p.state || '') === 'done') {
      S.updateProject(p.id, { state: 'finalizing' });
      S.flow.finalize(p.id, { backTo: 'done' });
    }
    return { project: await projectView(S, p.id) };
  });
  /** 批量做：勾选多条，共用一个补充框一起开始，每条各自一张作品卡 */
  app.post('/api/projects/:id/batch', async (req) => {
    const p = own(req);
    const ids = [...new Set(req.body?.benchmarkIds || [])].slice(0, 5);
    const rows = ids.map((id) => db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=?', id, p.id)).filter(Boolean);
    if (!rows.length) throw bad('先勾选要做的视频');
    // D-a：批量做同样先查余额；M4：只允许 choosing / ready
    if (!['choosing', 'ready', 'finding'].includes(p.state || 'choosing')) throw bad('这条作品已经开始制作了');
    billing.beforeSpend(p.account_id, 0.3, '看原视频', { projectId: p.id });
    const raw = req.body?.brief !== undefined ? String(req.body.brief) : p.briefRaw;
    // 循环之前统一校验 @ 的声音：不合法就 400，不建作品、不改状态、不排任务
    const bv = parseBrief(raw).mentions.voices[0];
    if (bv) { try { validVoiceId(S, p.account_id, bv.id); } catch (_) { throw bad('这个声音不能用，换一个吧'); } }
    const batch = newId('bat');
    const out = [];
    rows.forEach((bm, i) => {
      let pid = p.id;
      if (i > 0) {
        pid = newId('prj');
        db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,product,person,state,keywords,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          pid, p.account_id, `${p.name} · ${i + 1}`, p.industry, p.goal, raw, p.platform, 'benchmarks', 1, { ...p.settings, findProgress: undefined, paused: false, needCredits: false }, p.product, p.person, 'ready', p.keywords, now(), now());
        db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', newId('bm'), pid, p.account_id, bm.platform, bm.item_id, { ...j(bm.item, {}), saved: undefined }, 1, bm.reason, bm.scores, 'candidate', now());
      }
      S.applyBrief(pid, raw, { clearMissing: true });
      const bid = i > 0 ? db.get('SELECT id FROM benchmarks WHERE project_id=?', pid).id : bm.id;
      // 建好就记下选中的对标（不等 analyze 开跑才写；否则 make 先跑会「还没选要做的视频」）
      db.run('UPDATE projects SET batch_id=?, state=?, started_at=?, selected_benchmark_id=? WHERE id=?', batch, 'making', now(), bid, pid);
      db.run("UPDATE benchmarks SET status=CASE WHEN id=? THEN 'selected' ELSE 'candidate' END WHERE project_id=? AND status IN ('selected','candidate','found')", bid, pid);
      S.flow.analyze(pid, bid);
      S.flow.make(pid);
      out.push(pid);
    });
    return { projects: out };
  });
  /** 改补充需求（@ 人/货）：人/货确定后自动出形象预览 */
  app.put('/api/projects/:id/brief', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    S.applyBrief(p.id, String(req.body?.brief || ''), { clearMissing: p.state === 'ready' || p.state === 'choosing' });
    if (p.state === 'ready' || p.state === 'choosing') S.flow.lookbookIfReady(p.id);
    return { project: await projectView(S, p.id) };
  });
  /** 形象预览不满意：说一句重出（每次按真实成本扣） */
  app.post('/api/projects/:id/lookbook', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    if (!cfg.lookbook?.enabled) throw bad('形象预览没有打开');
    if (!p.storyboard) throw bad('原视频还在处理，稍等一下');
    const ex = S.flow.active(p.id, 'lookbook');
    if (ex) return { job: customerJob(ex) };
    S.updateProject(p.id, { lookbook: p.lookbook?.key ? { ...p.lookbook, status: 'pending' } : p.lookbook });
    return { job: customerJob(queue.enqueue({ type: 'lookbook', accountId: p.account_id, projectId: p.id, payload: { projectId: p.id, instruction: briefForModel(String(req.body?.instruction || '')).slice(0, 300) } })) };
  });
  /** 就按这个做：客户在确认页点了主按钮，才开始看原视频 → 文案 → 配音 → 一段段做 */
  app.post('/api/projects/:id/start', async (req) => {
    const p = own(req);
    // 只从确认页开始：其它状态（已开始 / 已完成 / 旧标签页）直接返回当前作品，不改状态、不排任务
    if (p.state !== 'ready') return { project: await projectView(S, p.id) };
    if (!p.selected_benchmark_id) throw bad('先选一条要做的视频');
    // P1-6：客户自选视频类型（可选）——先校验，不认识的直接 400，不改任何东西
    const videoType = req.body?.videoType !== undefined ? normalizeVideoType(req.body.videoType) : undefined;
    // P0-1：开工前做一次服务配置预检（只查配置，不发外部请求；mock 模式永远通过）——
    // 免得进了制作页、看到「正在看原视频」才因为缺配置炸掉
    const issues = S.providerIssues?.() || [];
    if (issues.length) {
      const detail = issues.map((x) => (typeof x === 'string' ? x : x.message)).join('；');
      app.log?.warn?.(`作品 ${p.id} 开工前配置预检没通过：${detail}`); // 具体缺哪个环境变量只进服务端日志（给管理员），客户只看到大白话
      throw new AppError(ERR.PROVIDER_CONFIG, `开工前检查没通过：${detail}`);
    }
    if (req.body?.brief !== undefined) S.applyBrief(p.id, String(req.body.brief), { clearMissing: true });
    // D100：用户点过就以用户为准；没点就用系统识别的（确认页已经显示成选中了）；都没有就留空，看原视频时补认
    const auto = j(db.get('SELECT item FROM benchmarks WHERE id=?', p.selected_benchmark_id)?.item, {})?.videoTypeAuto?.key || '';
    if (videoType) S.patchSettings(p.id, { videoType, videoTypeBy: p.settings?.videoTypeBy === 'user' || videoType !== auto ? 'user' : 'auto' });
    else if (!p.settings?.videoType && auto) S.patchSettings(p.id, { videoType: auto, videoTypeBy: 'auto' });
    else if (videoType === '') S.patchSettings(p.id, { videoType: '', videoTypeBy: null });
    if (cfg.lookbook?.enabled && S.flow.active(p.id, 'lookbook')) throw bad('形象预览还在出，好了就能开始');
    // D-a：开工前先查「看原视频」这笔（不够就 402，不改状态、不排任务）
    billing.beforeSpend(p.account_id, 0.3, '看原视频', { projectId: p.id });
    // 确认后才看原视频（还没看过的先排上；看过了就不重复看、不重复扣积分）
    if (!p.storyboard && !S.flow.active(p.id, 'analyze_benchmark')) S.flow.analyze(p.id, p.selected_benchmark_id);
    S.updateProject(p.id, { state: 'making', started_at: p.started_at || now() });
    return { job: customerJob(S.flow.make(p.id)), project: await projectView(S, p.id) };
  });
  /** 视频类型自选（P1-6）：不限制项目状态；只影响「看原视频」时的加速提示，不改变最终事实判断 */
  app.put('/api/projects/:id/video-type', async (req) => {
    const p = own(req);
    const videoType = normalizeVideoType(req.body?.videoType);
    S.patchSettings(p.id, { videoType, videoTypeBy: videoType ? 'user' : null });
    return { ok: true, videoType };
  });
  app.post('/api/projects/:id/pause', async (req) => { const p = own(req); assertNotFinalizing(p); S.flow.pause(p.id); return { project: await projectView(S, p.id) }; });
  app.post('/api/projects/:id/resume', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    S.flow.resume(p.id);
    // 看原视频上次失败了：重新排一次（不然 make 读到上次失败会立刻又失败，客户没有出路）
    if (p.state === 'making' && !p.storyboard && p.selected_benchmark_id && !S.flow.active(p.id, 'analyze_benchmark')) {
      const last = db.get("SELECT status FROM jobs WHERE project_id=? AND type='analyze_benchmark' ORDER BY created_at DESC LIMIT 1", p.id);
      if (last?.status === 'failed' || last?.status === 'cancelled') S.flow.analyze(p.id, p.selected_benchmark_id, { retry: true });
    }
    if (p.state === 'making' && !S.flow.active(p.id, 'make') && !S.flow.active(p.id, 'render')) S.flow.make(p.id);
    return { project: await projectView(S, p.id) };
  });

  /**
   * 边做边改：一句话针对 文案 / 配音 / 第 N 段 / 整条。没被提意见的部分继续做；已好的保持固定。
   * body: { target: 'script'|'voice'|'segment'|'all', segmentId?, text }
   */
  app.post('/api/projects/:id/revise', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const target = req.body?.target;
    const raw = String(req.body?.text || '').slice(0, 500);
    const { text, mentions } = parseBrief(raw);
    // P0-4：先校验 @ 的声音，避免「先写库再抛错」留下半截作品
    if (mentions.voices[0]) { try { validVoiceId(S, p.account_id, mentions.voices[0].id); } catch (e) { throw bad('这个声音不能用，换一个吧'); } }
    if (!text && !mentions.voices.length) throw bad('说一句想怎么改');
    if (target === 'script') {
      const sc = latestScript(S, p.id);
      if (!sc) throw bad('文案还没好，稍等一下');
      const refs = (mentions.scripts || []).map((x) => {
        const row = db.get('SELECT name, text FROM script_lib WHERE id=? AND account_id=? AND deleted_at IS NULL', x.id, p.account_id);
        return row ? `客户的口播稿《${row.name}》：${String(row.text).slice(0, 300)}` : '';
      }).filter(Boolean);
      const instruction = [briefForModel(raw), ...refs].filter(Boolean).join('\n'); // N2：给模型的那句话不带 @ / 文件名
      const r = await S.llm({ job: { account_id: p.account_id, project_id: p.id } }, 'scriptRevise', { goal: p.goal, instruction, lines: sc.lines }, { model: cfg.llm.models.script });
      const changed = [];
      for (const x of r?.lines || []) {
        const i = Number(x.index);
        const t = String(x.text || '').trim();
        if (sc.lines[i] && t && t !== sc.lines[i].text) { sc.lines[i] = { ...sc.lines[i], text: t, edited: true }; changed.push(i); }
      }
      if (changed.length) { db.run('UPDATE scripts SET lines=? WHERE id=?', sc.lines, sc.id); S.emit(p.account_id, { type: 'script', projectId: p.id }); S.flow.voice(p.id, { quiet: true }); }
      return { changed, note: r?.note || '', project: await projectView(S, p.id) };
    }
    // @场景：追加到 sceneNote（不混进 extraAll）；@文案：只在「针对文案」时用
    if ((mentions.scenes || []).length) {
      const notes = mentions.scenes.map((x) => {
        const as = db.get('SELECT name, meta FROM assets WHERE id=? AND account_id=?', x.id, p.account_id);
        const d = j(as?.meta, {}).desc;
        return d ? `场景换成「${d}」` : '场景用客户选的那张场景图（还没认出来，先按图来）';
      });
      const prev = String(p.settings.sceneNote || '');
      const next = [...new Set([...prev.split('；').filter(Boolean), ...notes])].join('；');
      S.patchSettings(p.id, { sceneNote: next.slice(0, 400) });
      if (!text) return { sceneNote: next, project: await projectView(S, p.id) };
    }
    if (target === 'voice') {
      const patch = {};
      if (mentions.voices[0]) {
        try { patch.voiceId = validVoiceId(S, p.account_id, mentions.voices[0].id); }
        catch (e) { throw bad('这个声音不能用，换一个吧'); }
      }
      const d = speedDelta(text);
      if (d) patch.voiceSpeed = Math.max(0.8, Math.min(1.3, Math.round(((p.settings.voiceSpeed || 1) + d) * 10) / 10));
      if (!Object.keys(patch).length) throw bad('可以 @ 一个声音，或者说「语速快一点 / 慢一点」');
      S.patchSettings(p.id, patch);
      S.flow.voice(p.id, { quiet: true }); // 配音好了会自动重做受影响段的嘴型
      return { voice: patch, project: await projectView(S, p.id) };
    }
    // 写进客户要求之前，把 @名称 去掉（@场景 走 sceneNote，@产品/@人物/@声音 各有字段；不要把文件名 / @ 带进去）
    const clean = String(text || '').replace(/@[^\s@，。；、]{1,40}/g, '').replace(/\s{2,}/g, ' ').trim();
    if (target === 'segment') {
      const seg = segRow(S, req.body?.segmentId);
      if (!seg || seg.project_id !== p.id) throw notFound('这一段不存在');
      if (['pending', 'paused', 'waiting_credits'].includes(seg.status)) {
        setSeg(S, seg.id, { extra_prompt: clean }); // 还没开始的段：轮到它时按新要求做
      } else {
        setSeg(S, seg.id, { extra_prompt: clean, status: 'rendering', redo: 1, final_status: null, final_candidate_id: null });
        const prev = seg.idx > 0 ? db.get('SELECT c.last_frame_key k FROM segments s JOIN candidates c ON c.id=s.chosen_candidate_id WHERE s.project_id=? AND s.idx=?', p.id, seg.idx - 1)?.k : null;
        S.flow.rerenderSegment(p.id, seg.id, { relayKey: cfg.video.relay ? prev : null });
      }
      S.emit(p.account_id, { type: 'segment', projectId: p.id, segmentId: seg.id });
      return { project: await projectView(S, p.id) };
    }
    if (target === 'all') {
      // 未开始部分全部按新要求；已好的段落问一下要不要重做
      S.patchSettings(p.id, { extraAll: [p.settings.extraAll, clean].filter(Boolean).join('；').slice(-500) });
      const done = db.all("SELECT id FROM segments WHERE project_id=? AND status='preview_ready'", p.id).length;
      return { askRedo: done, project: await projectView(S, p.id) };
    }
    throw bad('要改哪里？');
  });
  /**
   * 背景和人物（2026-12-17，所有视频）：背景换成哪张图、人物换成谁。
   * 背景不选 = 换成相近的场景（默认）；'keep' = 保持原视频的背景；人物不选 = 保留原视频里的人。
   * body: { scene?: assetId|'keep'|null, person?: portraitId|null, redo?: true }  ——只传要改的那一项
   *    已经开始做视频的段：必须带 redo: true，已开始过的段全部按新设置重做（按视频重新计费）
   */
  app.put('/api/projects/:id/refs', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const b = req.body || {};
    const patch = {};
    const settings = { ...p.settings };
    let changed = false;
    if ('scene' in b) {
      const keep = b.scene === 'keep';
      const id = b.scene && !keep ? String(b.scene) : null;
      if (id && !db.get("SELECT id FROM assets WHERE id=? AND account_id=? AND kind='scene' AND deleted_at IS NULL", id, p.account_id)) throw bad('这张背景图不能用，换一张吧');
      if ((settings.sceneRef?.assetId || null) !== id || !!settings.sceneKeep !== keep) changed = true;
      if (id) settings.sceneRef = { assetId: id, source: 'card' }; else delete settings.sceneRef;
      if (keep) settings.sceneKeep = true; else delete settings.sceneKeep;
      patch.settings = settings;
    }
    if ('person' in b) {
      const id = b.person ? String(b.person) : null;
      if (id && !db.get('SELECT id FROM portraits WHERE id=? AND account_id=?', id, p.account_id)) throw bad('这个人物不能用，换一个吧');
      if ((p.person?.portraitId || null) !== id) changed = true;
      patch.person = id ? { portraitId: id } : null;
    }
    if (!Object.keys(patch).length) throw bad('要换背景还是人物？');
    const started = db.all('SELECT id, status FROM segments WHERE project_id=? ORDER BY idx', p.id).filter((x) => !['pending', 'paused', 'waiting_credits'].includes(x.status));
    if (changed && started.length && !b.redo) throw Object.assign(bad(`已经开始做了，换了要重做已经开始的 ${started.length} 段`), { statusCode: 409 });
    S.updateProject(p.id, patch);
    const redo = changed && started.length ? redoSegments(p, started.map((x) => x.id)) : 0;
    const busy = started.filter((x) => x.status === 'rendering').length;
    return { changed, redo, busy, project: await projectView(S, p.id) };
  });
  /**
   * 变装视频：给每一套衣服选穿哪件（2026-12-17）。
   * body: { items: { "<套号>": { kind: 'product', productId } | { kind: 'plain' } } }  ——只传要改的套，其余沿用
   *    或 { allSame: productId }  ——「全部用这一件做」（变装前那套仍和原片一样）
   *    已经开始做视频（锁定）后再改：必须带 redo: true，只重做穿这几套的段（按视频重新计费）
   */
  // —— 卡点变装整条生成：造型方案（2026-12-18 D94）——
  const stylingOf = (p) => { if (!p.storyboard?.outfitWhole || !p.styling?.looks?.length) throw bad('这条作品没有造型方案'); return p.styling; };
  const videoStarted = (p) => !!db.get("SELECT id FROM candidates WHERE project_id=? AND remote_task_id IS NOT NULL LIMIT 1", p.id);
  /** 改背景 / 开头动作的文字（影响视频；已开始做视频后再改，要在分段上点「重做这段」才生效） */
  app.put('/api/projects/:id/styling', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const st = stylingOf(p);
    const b = req.body || {};
    const next = { ...st };
    if (typeof b.scene === 'string') next.scene = b.scene.trim().slice(0, 600);
    if (typeof b.opening === 'string') next.opening = b.opening.trim().slice(0, 800);
    S.updateProject(p.id, { styling: next });
    return { project: await projectView(S, p.id), videoStarted: videoStarted(p) };
  });
  /** 改某一套的造型文字并重出这张定妆照（约 0.25 元） */
  app.post('/api/projects/:id/styling/looks/:lookId', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const st = stylingOf(p);
    const id = Number(req.params.lookId);
    const lk = st.looks.find((x) => Number(x.lookId) === id);
    if (!lk) throw notFound('没有这一套');
    if (lk.imageStatus === 'generating') throw bad('这张正在出，稍等一下');
    const text = typeof req.body?.styleText === 'string' ? req.body.styleText.trim().slice(0, 600) : lk.styleText;
    S.updateProject(p.id, { styling: { ...st, looks: st.looks.map((x) => (Number(x.lookId) === id ? { ...x, styleText: text, imageStatus: 'pending', error: null } : x)) } });
    S.flow.styling(p.id);
    return { project: await projectView(S, p.id) };
  });
  /** 接着做视频：正常情况出好就自动往下走（D102），这里留给停下来的作品 */
  app.post('/api/projects/:id/styling/confirm', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const st = stylingOf(p);
    const notReady = st.looks.filter((x) => x.imageStatus !== 'ready');
    if (notReady.length) throw bad(`还有 ${notReady.length} 张定妆照没出好`);
    S.updateProject(p.id, { styling: { ...st, confirmedAt: Date.now() } });
    S.patchSettings(p.id, { needStyling: false });
    S.flow.stylingReady(p.id);
    return { project: await projectView(S, p.id) };
  });
  app.put('/api/projects/:id/looks', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const looks = p.storyboard?.looks;
    if (!looks?.detected) throw bad('这条视频没有换装，不用选');
    const ids = looks.items.map((x) => String(x.id));
    const prev = p.look_map?.items || {};
    const body = req.body || {};
    let items;
    if (body.allSame) {
      if (!S.productSnapshot(p.account_id, String(body.allSame))) throw bad('这个产品不能用，换一个吧');
      items = Object.fromEntries(looks.items.map((x) => [String(x.id), x.role === '变装前' ? { kind: 'plain' } : { kind: 'product', productId: String(body.allSame) }]));
    } else {
      const inItems = body.items && typeof body.items === 'object' ? body.items : null;
      if (!inItems || !Object.keys(inItems).length) throw bad('给每一套选好穿哪件');
      items = { ...prev };
      for (const [k, v] of Object.entries(inItems)) {
        if (!ids.includes(String(k))) throw bad('没有这一套');
        if (v?.kind === 'plain') items[k] = { kind: 'plain' };
        else if (v?.kind === 'product' && S.productSnapshot(p.account_id, String(v.productId || ''))) items[k] = { kind: 'product', productId: String(v.productId) };
        else throw bad('这个产品不能用，换一个吧');
      }
    }
    const missing = looks.items.filter((x) => !items[String(x.id)]);
    if (missing.length) throw bad(`第 ${missing.map((x) => x.id).join('、')} 套还没选`);
    if (!Object.values(items).some((x) => x.kind === 'product')) throw bad('至少要有一套穿你的产品');
    if (p.storyboard?.outfitWhole) {
      const n = lookImagePlan(looks.items.map((x) => ({ lookId: x.id, ...items[String(x.id)] }))).used.length;
      if (n > MAX_LOOK_IMAGES) throw bad(`一条视频最多换 ${MAX_LOOK_IMAGES} 套不同的衣服，现在是 ${n} 套，请让几套穿同一件`);
    }
    const locked = !!p.look_map?.lockedAt;
    const changed = ids.filter((k) => JSON.stringify(prev[k] || null) !== JSON.stringify(items[k]));
    if (locked && changed.length && !body.redo) throw Object.assign(bad('已经开始做了，换这一套要重做穿它的那几段'), { statusCode: 409 });
    S.setLookMap(p.id, items, 'customer');
    // 卡点变装整条生成：换了某套穿哪件，造型方案和定妆照作废，重新出（还没确认才这样；确认后改要重做视频）
    if (p.storyboard?.outfitWhole && changed.length && !p.styling?.confirmedAt) { S.updateProject(p.id, { styling: null }); S.patchSettings(p.id, { needStyling: false }); }
    let redo = 0;
    if (locked && changed.length) {
      // 只重做「穿了改动那几套」、且已经开始做过的段；还没开始的段轮到它时自然按新的做
      const ids = db.all('SELECT id FROM segments WHERE project_id=? ORDER BY idx', p.id).map((r) => segRow(S, r.id)).filter((seg) => (seg.look_spans || []).some((x) => changed.includes(String(x.look)))).map((x) => x.id);
      redo = redoSegments(p, ids);
    }
    S.flow.looksReady(p.id);
    return { changed: changed.length, redo, project: await projectView(S, p.id) };
  });
  /** 整条改了之后：已好的段也按新要求重做 */
  app.post('/api/projects/:id/revise/redo-done', async (req) => {
    const p = own(req);
    assertNotFinalizing(p);
    const rows = db.all("SELECT id FROM segments WHERE project_id=? AND status='preview_ready' ORDER BY idx", p.id);
    for (const r of rows) setSeg(S, r.id, { status: 'pending', redo: 1, approved: 0, final_status: null, final_candidate_id: null });
    if (!S.flow.active(p.id, 'render')) S.flow.render(p.id, { force: false });
    return { redo: rows.length, project: await projectView(S, p.id) };
  });

  // —— 我的作品 ——
  app.get('/api/works', async (req) => {
    const a = need(req);
    const filter = String(req.query.filter || 'all');
    const rows = db.all("SELECT * FROM projects WHERE account_id=? AND deleted_at IS NULL ORDER BY updated_at DESC LIMIT 200", a.id);
    const out = [];
    for (const r of rows) {
      const p = S.project(r.id);
      const st = workStatus(S, p);
      if (filter !== 'all' && st.key !== filter) continue;
      const rd = db.get("SELECT * FROM renders WHERE project_id=? AND status='succeeded' ORDER BY version DESC LIMIT 1", p.id);
      const sc = latestScript(S, p.id);
      const bm = p.selected_benchmark_id ? db.get('SELECT item FROM benchmarks WHERE id=?', p.selected_benchmark_id) : null;
      out.push({
        id: p.id, name: p.name, state: p.state, status: st, createdAt: p.created_at, updatedAt: p.updated_at,
        // 封面：成片封面 > 自己存的原视频封面（看原视频时 / 确认页存的）> 抖音的封面地址（会过期，最后才用）
        cover: await (async () => { const it = j(bm?.item, {}) || {}; const key = rd?.cover_key || p.storyboard?.source?.coverKey || it.saved?.coverKey; if (key) { try { return await S.url(key); } catch (_) {} } return it.cover || p.cover || null; })(),
        downloadUrl: rd?.video_key ? `${await S.url(rd.video_key)}&download=1` : null, title: sc?.title ? `${sc.title} ${(sc.hashtags || []).join(' ')}` : '',
        localSaved: !!rd?.local_path, expiresAt: p.expires_at, daysLeft: p.expires_at ? Math.max(0, Math.ceil((p.expires_at - now()) / 86400e3)) : null,
      });
    }
    return { works: out };
  });
  /** 再做一条同款：同一条爆款、同样的补充需求，新建一条作品（停在确认页，不提前看原视频） */
  app.post('/api/projects/:id/again', async (req) => {
    const p = own(req);
    const bm = p.selected_benchmark_id && db.get('SELECT * FROM benchmarks WHERE id=?', p.selected_benchmark_id);
    const pid = newId('prj');
    db.run('INSERT INTO projects(id,account_id,name,industry,goal,brief,platform,stage,auto_mode,settings,product,person,state,keywords,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      pid, p.account_id, `${p.name.replace(/ · 再做\d*$/, '')} · 再做`, p.industry, p.goal, p.briefRaw, p.platform, bm ? 'benchmarks' : 'keywords', 1, { bgm: p.settings.bgm, subtitles: p.settings.subtitles, about: p.settings.about, voiceId: p.settings.voiceId }, p.product, p.person, bm ? 'ready' : 'finding', p.keywords, now(), now());
    S.applyBrief(pid, p.briefRaw);
    if (bm) {
      const bid = newId('bm');
      db.run('INSERT INTO benchmarks(id,project_id,account_id,platform,item_id,item,rank,reason,scores,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', bid, pid, p.account_id, bm.platform, bm.item_id, { ...j(bm.item, {}), saved: undefined, reuse: { projectId: p.id, benchmarkId: bm.id } }, 1, bm.reason, bm.scores, 'selected', now());
      S.updateProject(pid, { selected_benchmark_id: bid });
    } else S.flow.keywords(pid);
    return { projectId: pid };
  });

  app.get('/api/meta/industries', async () => ({ industries: INDUSTRIES }));
}

/** 产品图软提醒（不拦截） */
export function productTips(b) {
  const tips = [];
  if ((b.asset_ids || []).length < 3) tips.push('产品图建议 3~8 张：正面、侧面、背面各一张，再加 1~2 张细节特写');
  if (!b.immutable) tips.push('填一句不能变的地方，比如「瓶身蓝色、LOGO 在正中」');
  return tips;
}
