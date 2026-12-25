// 素材：人物参考（付费人像库 asset:// / 不认证时用照片特征文字描述）、产品参考（可选）、定妆图、人像授权与认证。
import { id as newId, now, j } from '../db/index.js';
import { PROMPTS } from '../prompts/index.js';
import { AppError, ERR } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';

export function portraitRow(S, id) {
  const r = S.db.get('SELECT * FROM portraits WHERE id=?', id);
  return r && { ...r, asset_ids: j(r.asset_ids, []), remote_asset_ids: j(r.remote_asset_ids, []), description: j(r.description, null) };
}

/** 产品参考图（dataURL，图片可以 base64） */
export async function productRefs(S, p, dir, max = 4, seg = null) {
  const prods = seg ? segmentProducts(S, p, seg) : [p.product || {}];
  // 一段里有好几件（快切变装）：每件最多 2 张，总数不超过 max；只有一件时和以前一样取满
  const per = prods.length > 1 ? Math.max(1, Math.min(2, Math.floor(max / prods.length))) : max;
  const out = [];
  for (const [pi, pr] of prods.entries()) {
    for (const id of (pr?.assetIds || []).slice(0, per)) {
      if (out.length >= max) break;
      let a; try { a = S.asset(id, p.account_id); } catch { continue; }
      out.push({ url: await S.dataUrlOfKey(a.storage_key, dir), key: a.storage_key, label: `产品参考图${out.length + 1}`, productIdx: pi, productName: pr.name || '' });
    }
  }
  return out;
}

/** 客户选的背景参考图（settings.sceneRef）：本账号、没删的场景图才算；没选返回 null = 保留原视频背景 */
export function sceneAsset(S, p) {
  const id = p.settings?.sceneRef?.assetId;
  if (!id) return null;
  const a = S.db.get("SELECT id, name, storage_key FROM assets WHERE id=? AND account_id=? AND kind='scene' AND deleted_at IS NULL", id, p.account_id);
  return a ? { assetId: a.id, name: a.name || '', key: a.storage_key } : null;
}
export async function sceneRef(S, p, dir) {
  const a = sceneAsset(S, p);
  if (!a) return null;
  try { return { ...a, url: await S.dataUrlOfKey(a.key, dir), label: '背景参考图' }; } catch (_) { return null; }
}

const r2 = (x) => Math.round(Number(x) * 100) / 100;

/**
 * 变装视频：这一段里每个时间段穿哪件（时间相对这一段开头，秒）。
 * 返回 null = 不是变装视频（或老数据），整段按主产品做；
 * 否则 [{ look, start, end, product, before }]：product 是产品快照，null 表示这一套不展示客户产品；before = 变装前，穿的就是原片那套（D104）。
 * 对位表里没写这一套、或绑定的产品已经删了 → 退回主产品（不悄悄变成普通衣服）。
 */
/** 口播作品（用自己的口播稿、人物照原片开口说）不按换装处理（2026-12-20：珠宝口播被误判成变装，检查按「18 秒切回日常装」判了不合格） */
export function noLooks(S, p) {
  return !p?.storyboard?.outfitWhole && !!(p?.storyboard?.timeline?.custom || (p?.mentions?.scripts || []).length);
}
export function lookPlanOf(S, p, seg) {
  if (noLooks(S, p)) return null;
  const spans = typeof seg?.look_spans === 'string' ? j(seg.look_spans, null) : seg?.look_spans;
  const items = p.look_map?.items;
  if (!Array.isArray(spans) || !spans.length || !items) return null;
  const base = Number(seg.start) || 0;
  const main = p.product?.productId || p.product?.assetIds?.length ? p.product : null;
  const first = new Set((p.storyboard?.looks?.items || []).filter((x) => x.role === '变装前').map((x) => x.id));
  return spans.map((x) => {
    const b = items[x.look];
    let product = main;
    if (b?.kind === 'plain') product = null;
    else if (b?.kind === 'product') product = S.productSnapshot(p.account_id, b.productId) || main;
    return { look: x.look, start: r2(Math.max(0, x.start - base)), end: r2(Math.max(0, x.end - base)), product, ...(!product && first.has(x.look) ? { before: true } : {}) };
  });
}

/** 这一段要用到的产品（按出场顺序去重）；不是变装视频就是主产品 */
export function segmentProducts(S, p, seg) {
  const plan = seg ? lookPlanOf(S, p, seg) : null;
  if (!plan) return [p.product || {}];
  const out = [];
  for (const x of plan) if (x.product && !out.some((y) => y.productId === x.product.productId)) out.push(x.product);
  return out;
}

/** 变装视频里客户绑定的所有产品名（按出场顺序）；不是变装视频返回 [] */
export function lookedProductNames(S, p) {
  const items = p.look_map?.items;
  if (!p.storyboard?.looks?.detected || !items) return [];
  const out = [];
  for (const x of p.storyboard.looks.items) {
    const b = items[x.id];
    const snap = b?.kind === 'product' ? S.productSnapshot(p.account_id, b.productId) : null;
    if (snap && !out.includes(snap.name)) out.push(snap.name);
  }
  return out;
}

/** 这一段的产品名（给提示词 / 检查用）：多件用「、」连起来；一件都没有（整段普通衣服）返回空串 */
export function segmentProductName(S, p, seg) {
  const plan = seg ? lookPlanOf(S, p, seg) : null;
  if (!plan) return p.product?.name || '产品';
  return segmentProducts(S, p, seg).map((x) => x.name).filter(Boolean).join('、');
}

/**
 * 人物参考：
 *  - 人像库已入库（active）→ asset://（Seedance 允许）
 *  - 没有权益包 / 未入库 → 文字描述（视觉模型把人物图描述成外貌文字），并提示效果差异
 *  - 没有人物 → none（模型换成同气质的近似人物）
 */
/** 自拍视频挑出来的正脸帧（没有自拍视频就是 null） */
export function selfieFrameKey(S, pr) {
  const vid = S.db.get('SELECT video_asset_id v FROM portraits WHERE id=?', pr.id)?.v;
  if (!vid) return null;
  try { return S.asset(vid).meta?.frameKey || null; } catch { return null; }
}

export async function personRefs(S, ctx, p, dir) {
  const pid = p.person?.portraitId;
  if (!pid) return { mode: 'none', images: [], text: '' };
  const pr = portraitRow(S, pid);
  if (!pr) return { mode: 'none', images: [], text: '' };
  if (pr.status === 'active' && pr.remote_asset_ids.length && S.providers.portrait.libraryEnabled) {
    return { mode: 'asset', images: pr.remote_asset_ids.slice(0, 2).map((id, i) => ({ url: `asset://${id}`, label: `人物参考${i + 1}` })), text: pr.description?.promptZh || '', portrait: pr };
  }
  let desc = pr.description;
  if (!desc) {
    const imgs = [];
    for (const aid of pr.asset_ids.slice(0, 3)) imgs.push({ url: await S.dataUrlOfKey(S.asset(aid).storage_key, dir), label: `人物照片${imgs.length + 1}` });
    const face = selfieFrameKey(S, pr);
    if (face) imgs.push({ url: await S.dataUrlOfKey(face, dir), label: '自拍视频里的正脸' });
    desc = await S.llm(ctx, 'personDescribe', {}, { vision: true, images: imgs, label: '识别人物特征' });
    S.db.run('UPDATE portraits SET description=?, updated_at=? WHERE id=?', desc, now(), pr.id);
  }
  return { mode: 'text', images: [], text: desc?.promptZh || '', portrait: pr };
}

export function lookbookHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const dir = S.tmpDir('look');
      try {
        ctx.progress(0.1, '准备人物和产品参考图');
        const products = await productRefs(S, p, dir, 4);
        const person = await personRefs(S, ctx, p, dir);
        const personImgs = [];
        if (person.portrait && person.mode !== 'none') {
          for (const aid of person.portrait.asset_ids.slice(0, 2)) personImgs.push({ url: await S.dataUrlOfKey(S.asset(aid).storage_key, dir), key: S.asset(aid).storage_key });
          const face = selfieFrameKey(S, person.portrait);
          if (face) personImgs.push({ url: await S.dataUrlOfKey(face, dir), key: face });
        }
        // 以对标画面为构图参考（替换逻辑：几乎一比一还原构图和动作）
        const firstShot = p.storyboard?.shots?.find((s) => s.vision?.productVisible) || p.storyboard?.shots?.[0];
        const frameKey = firstShot?.keyframes?.mid || firstShot?.keyframes?.first || null;
        const frame = frameKey ? [{ url: await S.dataUrlOfKey(frameKey, dir), key: frameKey }] : [];
        const productName = p.product?.name || '产品';
        const { prompt } = PROMPTS.lookbook.build({ productName, immutable: p.product?.immutable, shotDesc: firstShot?.vision?.action, styleAnchor: p.storyboard?.styleAnchor || p.storyboard?.analysis?.styleAnchor, hasPerson: personImgs.length > 0, hasProduct: products.length > 0, personText: person.text, hasFrame: frame.length > 0, instruction: [p.brief, ctx.payload.instruction].filter(Boolean).join('；') });
        S.precheck(p, 0.25, '形象预览');
        ctx.progress(0.3, '正在出形象预览');
        const refs = [...personImgs, ...products, ...frame];
        const localFiles = [];
        for (const x of refs.slice(0, 3)) localFiles.push(await S.localCopy(x.key, dir));
        let r;
        try { r = await S.providers.image.edit({ prompt, images: refs, localFiles }); }
        catch (e) {
          if (e.code !== ERR.PRIVACY_IMAGE) throw e;
          ctx.warn('人物照片这次没能直接使用，改用照片特征生成定妆图');
          r = await S.providers.image.edit({ prompt: `${prompt}\n人物外貌：${person.text}`, images: [...products, ...frame], localFiles: localFiles.slice(-2) });
        }
        S.recordCost(ctx, r.cost, { kind: 'image', note: '定妆图', label: '形象预览' }); // 每次（重）生成都按真实成本扣
        const version = (p.lookbook?.version || 0) + 1;
        const key = `${S.keyPrefix(p.account_id, p.id)}/lookbook_v${version}.jpg`;
        await S.putBuffer(key, r.buffer);
        S.updateProject(p.id, { lookbook: { status: 'pending', key, version, prompt, personMode: person.mode, hasProduct: products.length > 0, createdAt: now() } });
        ctx.progress(1, '形象预览好了');
        return { key };
      } finally { S.rmTmp(dir); }
    },
  };
}

/**
 * 人像授权入库（真人：同意书 → H5 活体 → 入库；虚拟：直接入库）。轮询式任务，用 yield 等待外部状态。
 */
export function portraitHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const pr = portraitRow(S, ctx.payload.portraitId);
      if (!pr) throw new NonRetryableError(ERR.BAD_INPUT, '人像不存在');
      const P = S.providers.portrait;
      const set = (patch) => { const cols = Object.keys(patch); S.db.run(`UPDATE portraits SET ${cols.map((c) => `${c}=?`).join(',')}, updated_at=? WHERE id=?`, ...cols.map((c) => patch[c]), now(), pr.id); S.emit(pr.account_id, { type: 'portrait', portraitId: pr.id }); };
      if (!P.libraryEnabled || ctx.payload.verify === false) { set({ status: 'text_only' }); return { status: 'text_only' }; }
      if (pr.kind === 'real') {
        const sess = await ctx.step('liveness', async () => {
          const s = await P.createLivenessSession({ name: pr.name });
          set({ status: 'liveness_pending', liveness_url: s.url, liveness_session: s.sessionId });
          S.notify(pr.account_id, { kind: 'action', title: '请完成人像认证（约 1 分钟）', body: '用手机扫码或打开链接，按提示眨眨眼、转转头就行。认证后生成的视频里，这张脸会更稳定、更像你。' });
          return s;
        });
        const res = await P.getLivenessResult({ sessionId: sess.sessionId });
        if (res.status === 'failed') { set({ status: 'failed', error: '认证没通过，可以重新认证，或先不认证直接用' }); throw new NonRetryableError(ERR.BAD_INPUT, '人像认证没通过，请重新认证'); }
        if (res.status !== 'passed') ctx.yield(S.cfg.providerMode === 'mock' ? 2000 : 10000, '等待你完成人像认证');
      }
      const group = await ctx.step('group', async () => { const g = await P.createGroup({ name: pr.name, kind: pr.kind, sessionId: pr.liveness_session }); set({ group_id: g.groupId, status: 'uploading' }); return g; });
      const remote = await ctx.step('assets', async () => {
        const ids = [];
        for (const aid of pr.asset_ids) {
          const a = S.asset(aid);
          const url = S.cfg.providerMode === 'mock' ? await S.url(a.storage_key) : await S.modelUrl(a.storage_key);
          ids.push((await P.createAsset({ groupId: group.groupId, url, name: `${pr.name}-${ids.length + 1}` })).assetId);
        }
        set({ remote_asset_ids: ids });
        return ids;
      });
      const states = await Promise.all(remote.map((id) => P.getAsset({ assetId: id })));
      if (states.some((s) => s.status === 'failed')) { set({ status: 'failed', error: '照片没通过（可能照片里有多个人，或和认证时不是同一个人），换张单人清晰照片再试' }); throw new NonRetryableError(ERR.BAD_INPUT, '人像照片没通过'); }
      if (states.some((s) => s.status !== 'active')) ctx.yield(S.cfg.providerMode === 'mock' ? 2000 : 30000, '人像正在生效');
      set({ status: 'active', error: null });
      S.notify(pr.account_id, { kind: 'done', title: `人像「${pr.name}」可以用了`, body: '生成视频时会稳定使用这张脸。' });
      return { status: 'active' };
    },
  };
}


/**
 * 说话视频（人物的「自拍视频」，2026-12-19 D95）：取中间 5 秒（多了剪掉）当模特参考（口播作品发给视频模型当 @视频2），
 * 同一段的声音单独存一份（客户没选配音时当音色参考 @音频1），再抽一张正脸帧补进人物参考。不收费（本地处理）。
 */
export const TALK_CLIP_SEC = 5;
export async function prepareSelfie(S, assetId) {
  const { cutSegment, extractFrame, probe, ffmpeg } = await import('@lj/media');
  const a = S.asset(assetId);
  const dir = S.tmpDir('selfie');
  try {
    const src = await S.localCopy(a.storage_key, dir);
    const { duration, hasAudio } = await probe(src);
    const len = Math.min(TALK_CLIP_SEC, duration);
    const start = Math.max(0, (duration - len) / 2);
    const clip = await cutSegment(src, start, start + len, `${dir}/clip.mp4`, { audio: true });
    const frame = await extractFrame(src, start + len / 2, `${dir}/face.jpg`, { width: 1080 });
    const base = a.storage_key.replace(/\.[^.]+$/, '');
    await S.putFile(`${base}_clip.mp4`, clip);
    await S.putFile(`${base}_face.jpg`, frame);
    let voiceKey = null;
    if (hasAudio !== false) {
      try {
        // 响度拉到正常口播的水平（手机自拍常常偏小声），单声道 mp3
        await ffmpeg(['-ss', start.toFixed(3), '-i', src, '-t', len.toFixed(3), '-vn', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '44100', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '128k', `${dir}/voice.mp3`]);
        voiceKey = `${base}_voice.mp3`;
        await S.putFile(voiceKey, `${dir}/voice.mp3`);
      } catch (_) { voiceKey = null; }
    }
    S.db.run('UPDATE assets SET meta=? WHERE id=?', { ...a.meta, clipKey: `${base}_clip.mp4`, frameKey: `${base}_face.jpg`, voiceKey, clipStart: start, clipLen: len, talkV: 2 }, a.id);
  } finally { S.rmTmp(dir); }
}

/**
 * 人物的说话视频（D95）：{ clipKey, voiceKey, frameKey }；没有返回 null。老数据（取的是 6 秒、没存声音）用之前重新处理一次。
 */
export async function talkRefOf(S, pr) {
  const vid = pr?.id ? S.db.get('SELECT video_asset_id v FROM portraits WHERE id=?', pr.id)?.v : null;
  if (!vid) return null;
  let a; try { a = S.asset(vid); } catch { return null; }
  if (!a.meta?.clipKey || a.meta?.talkV !== 2) { await prepareSelfie(S, vid); a = S.asset(vid); }
  return a.meta?.clipKey ? { assetId: vid, clipKey: a.meta.clipKey, voiceKey: a.meta.voiceKey || null, frameKey: a.meta.frameKey || null } : null;
}

/** 声音复刻：一次性费用按「成本×2」扣；复刻好后 @ 的「声音」分栏里就有「XX的声音」 */
export function voiceCloneHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const pr = S.db.get('SELECT * FROM portraits WHERE id=?', ctx.payload.portraitId);
      if (!pr?.voice_asset_id) return { skipped: true };
      const a = S.asset(pr.voice_asset_id);
      const set = (patch) => { const cols = Object.keys(patch); S.db.run(`UPDATE portraits SET ${cols.map((c) => `${c}=?`).join(',')}, updated_at=? WHERE id=?`, ...cols.map((c) => patch[c]), now(), pr.id); S.emit(pr.account_id, { type: 'portrait', portraitId: pr.id }); };
      const st = ctx.getStep('clone');
      if (!st) {
        S.billing.beforeSpend(pr.account_id, S.cfg.tts.clonePriceYuan, '声音定制');
        const used = new Set(S.db.all("SELECT voice_id FROM portraits WHERE voice_id IS NOT NULL").map((x) => x.voice_id));
        const speakerId = S.cfg.tts.cloneSpeakerIds.find((x) => !used.has(x));
        const r = await S.providers.tts.cloneVoice({ audioBuffer: await S.storage.getBuffer(a.storage_key), format: a.storage_key.split('.').pop(), speakerId });
        S.recordCost(ctx, r.cost, { kind: 'voice_clone', note: '声音复刻', label: '声音定制' });
        set({ voice_id: r.voiceId, voice_status: r.status === 'ready' ? 'ready' : 'training' });
        ctx.setStep('clone', { voiceId: r.voiceId });
      }
      const cur = S.db.get('SELECT voice_id, voice_status FROM portraits WHERE id=?', pr.id);
      if (cur.voice_status !== 'ready') {
        const r = await S.providers.tts.cloneStatus({ voiceId: cur.voice_id });
        if (r.status === 'failed') { set({ voice_status: 'failed' }); throw new NonRetryableError(ERR.BAD_INPUT, '声音样本没通过，换一段安静、只有你一个人的录音再试'); }
        if (r.status !== 'ready') ctx.yield(S.cfg.providerMode === 'mock' ? 1000 : 20000, '正在定制声音');
        set({ voice_status: 'ready' });
      }
      S.notify(pr.account_id, { kind: 'done', title: `「${pr.name}的声音」可以用了`, body: '在补充框里打 @，「声音」一栏就能选。' });
      return { ok: true };
    },
  };
}
