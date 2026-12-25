// 卡点变装：整条一次生成（2026-12-18 用户验收的做法，见 docs/DECISIONS.md D94）
//   原片每 0.5 秒左右甩一下换一套，切段再拼会让转场塑料、动作一顿一顿；改成整条一次交给万相：
//   ① 看完原视频、对好每套穿哪件 → ② 大模型写造型方案（近似背景 / 开头新动作 / 每套的发型妆容发饰鞋子）
//   → ③ Seedream 每套出一张定妆照（影棚背景，只定样子）→ ④ 都出好直接往下做，不等客户确认（2026-12-25，D102）
//   → ⑤ 万相整条一次生成（参考原片，只换开头动作、衣服妆造、背景材质颜色，其余逐帧照原片）→ ⑥ 合成时转 30 帧。
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { now } from '../db/index.js';
import { ERR } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';
import { extractFrame, ffmpeg } from '@lj/media';
import { mapLimit } from './parallel.js';

/** 判定：认出 ≥4 套、或换装后的每套平均不到 2 秒；整条 ≤45 秒（万相一次最长 45 秒）。OUTFIT_WHOLE=off 关掉 */
export function isBeatOutfit(looks, total, { enabled = true, maxSec = 45 } = {}) {
  if (!enabled || !looks?.detected || !(total > 0) || total > maxSec) return false;
  const after = (looks.items || []).filter((x) => x.role !== '变装前');
  if (after.length < 2) return false;
  const avg = after.reduce((a, x) => a + (Number(x.seconds) || 0), 0) / after.length;
  return after.length >= 4 || avg < 2;
}

/** 按时间先后排出每一次出场：[{ lookId, start, end }]（一套可能出场好几次） */
export function appearances(looks) {
  const out = [];
  for (const x of looks?.items || []) for (const [a, b] of x.ranges || []) out.push({ lookId: x.id, start: Number(a), end: Number(b) });
  return out.sort((p, q) => p.start - q.start);
}

/** 去掉「（与第二张图人物大小一致）」这类指代附图的话：视频模型那边的图片编号是另一套，会看错 */
export const dropImageRefs = (s) => String(s || '').replace(/[（(][^（()）]*(?:第[一二两三1-3]张图|(?:原视频)?图\s*[一二12])[^（()）]*[)）]/g, '').trim();

/** 每套的造型文字（客户能改）：发型 / 妆容 / 发饰首饰 / 鞋子 */
export const styleTextOf = (x) => [`发型：${x.hair || ''}`, `妆容：${x.makeup || ''}`, `发饰和首饰：${x.accessories || ''}`, `鞋子：${x.shoes || ''}`].join('\n');

/** 定妆照提示词（与 12-18 试做 v3 一致：两张头肩照定长相、衣服图只取衣服、纯浅灰影棚背景）；shots = 变装前那套用几张原片截图当衣服图（图3 起，D104） */
export function lookbookPrompt({ outfit, garment = true, shots = 0, styleText }) {
  const who = '图1、图2是同一位模特本人：照片里的人必须一眼认出是她——脸型、五官比例、眼型、鼻型、唇形、发际线都和图1、图2一致，女性身材；发型和妆容按下面的造型变化，长相不变。';
  const pics = Array.from({ length: shots }, (_, i) => `图${i + 3}`).join('、');
  const refs = shots ? `${who}${pics}是同一套穿搭的视频截图，只取人身上的衣服：上装、下装、外套和层次的款式、颜色、材质、图案和细节都与${pics}完全一致；${pics}里的人、背景和叠在画面上的文字都不采用，衣服被文字、手或头发挡住的地方按同一件衣服自然补全。` : garment ? `${who}图3是一套衣服，只取衣服本身，款式、颜色、材质、图案和细节与图3完全一致，图3里的人不采用。` : who;
  const wear = shots ? `她穿着${pics}里的这套衣服（${outfit}）` : garment ? `她穿着图3的${outfit}` : `她穿着${outfit}`;
  return `${refs}\n生成一张竖版 9:16 写实全身定妆照：纯浅灰色影棚背景、柔和均匀的影棚光，这位女性全身入镜、面向镜头自然站立，表情冷酷、下巴微收、眼神直视镜头、嘴角平直。${wear}。\n造型：${String(styleText || '').replace(/\n/g, '；')}\n人物比例自然，真实摄影质感，清晰锐利。`;
}

const f2 = (x) => Number(x).toFixed(2);
/**
 * 整条一次生成的视频提示词（与 12-18 验收的试做 v4 同一结构；背景按客户要求改成「近似原片、只改材质颜色」）。
 * looks：按出场顺序的定妆照（@图片1 起），apps：每一次出场 { idx: 第几张定妆照, start, end }；before = 开头那套是变装前，穿的就是原片那套（D104）。
 */
export function wholeOutfitPrompt({ scene, opening, apps, names, total, before = false }) {
  const first = apps[0];
  const rest = apps.slice(1);
  const lines = [
    '参考@视频1生成同一条视频。除了下面写明要换的三处（开头动作、人物的衣服和妆造、背景的细节），其他全部与@视频1逐帧一致：镜头机位和角度、构图、景别、透视、人物在画面中的位置和大小、走位路线、步伐、动作、停顿、和镜头的距离、剪辑节奏、每一次转场的时刻和转场特效。',
    `背景：空间结构和所有物体的位置、大小、形状与@视频1完全相同，整体明暗和色调也和@视频1一样，只做这几处小改动：${scene}`,
    `人物是@图片1~@图片${names.length}里的同一位女性，长相始终不变；表情和神态照@视频1：表情冷酷、下巴微收、眼神直视镜头、嘴角平直。@图片1~@图片${names.length}只用来定每一套的衣服、发型、妆容、发饰和鞋子，图里的站姿、角度、人物大小和背景都不采用（人物在画面里的位置和大小始终以@视频1为准）。`,
    // 12-19 线上 prj_00c29e0e：开头动作写「停在走廊口正中」，模型理解成离镜头很近，之后人一直原地踏步、大小不变；
    // 原片第一次转场时人在走廊深处，之后一路走到镜头前——结束位置直接对到@视频1那一帧，不靠文字描述
    `${f2(first.start)}~${f2(first.end)}秒：人物是@图片${first.idx + 1}的样子${before ? '，这时还没换装，穿的就是@视频1这段时间里的那套衣服（款式、颜色和搭配都和@视频1一样），到第一次转场才换成下一套' : ''}；机位、景别与@视频1一样，只把人物的动作换成：${String(opening || '').trim().replace(/[。；;，,\s]+$/, '')}。动作结束时（${f2(first.end)}秒）人物在画面中的位置、大小、和镜头的距离都和@视频1第${f2(first.end)}秒那一帧完全一样，从那里接上第一次转场。`,
  ];
  if (rest.length) {
    // 转场特效不替模型描述（12-19 用户：要参考@视频1的特效去做、一次到位），只要求每一次都照@视频1同一时刻的那次转场；
    // 时间是原片真实的转场帧（snapLooksToCuts），和参考视频里的特效对得上——12-18 线上那条时间偏早 0.24 秒以上的 3 次全变成了硬切
    lines.push(`转场：@视频1里一共有 ${rest.length} 次转场，每一次的转场特效都照@视频1在同一时刻的那一次来做（特效的样子、方向、快慢、持续的帧数和残影的模糊程度都和@视频1一样）；${rest.length} 次一次都不能少，最后几次也和前面一样完整，不能变成直接硬切；转场时画面里不能出现两个清楚的人并排站着。`);
    lines.push(`${f2(first.end)}秒之后人物沿@视频1的走位路线一直往前走，每一时刻在画面中的位置、大小、和镜头的距离都和@视频1同一时刻一样（@视频1里人走近了多少，生成的就走近多少），不能原地踏步，到${f2(total)}秒时和@视频1最后一帧一样。`);
    lines.push(`${f2(first.end)}秒之后完全照@视频1：人物的走位路线、步伐、姿态、停顿、在画面中的位置和大小与@视频1逐帧一致；@视频1每转场一次就换成下一套，按顺序、${new Set(apps.map((a) => a.idx)).size < apps.length ? '' : '不重复、'}不跳过：` + rest.map((a, i) => `第${i + 1}次转场（@视频1第${f2(a.start)}秒那一次）→ ${f2(a.start)}~${f2(Math.min(a.end, total))}秒变成@图片${a.idx + 1}的样子（${names[a.idx]}）`).join('；') + '。');
  }
  lines.push('每一次换装都发生在这次转场特效最强的那一刻，时间和@视频1的转场对齐到帧。画面清晰稳定，人物动作流畅连贯。');
  return lines.join('\n');
}

/** 头肩近照：人脸框往外扩（左右各 1.4 倍脸宽、上 0.8 倍、下 2.2 倍脸高），裁成方形附近；认不出脸就原图 */
async function faceCrop(S, ctx, srcFile, out, label) {
  try {
    const dataUrl = await S.dataUrlOfFile(srcFile);
    const r = await S.providers.face.detect(dataUrl, { hasFace: true });
    S.recordCost(ctx, r.cost, { kind: 'vision', note: '人脸检测（定妆照参考）', label });
    const f = [...(r.faces || [])].sort((a, b) => b.w * b.h - a.w * a.h)[0];
    if (!f) return srcFile;
    const x0 = Math.max(0, f.x - f.w * 1.4), x1 = Math.min(1, f.x + f.w * 2.4);
    const y0 = Math.max(0, f.y - f.h * 0.8), y1 = Math.min(1, f.y + f.h * 3.2);
    await ffmpeg(['-i', srcFile, '-vf', `crop=trunc(iw*${(x1 - x0).toFixed(4)}/2)*2:trunc(ih*${(y1 - y0).toFixed(4)}/2)*2:trunc(iw*${x0.toFixed(4)}):trunc(ih*${y0.toFixed(4)})`, '-q:v', '2', out]);
    return out;
  } catch (e) { ctx.warn(`人脸位置没认出来，用原图：${e.message}`); return srcFile; }
}

/** 同时下载的素材各放各的子目录：不同素材可能同名，放一起会互相盖掉 */
const subDir = (dir, name) => { const d = join(dir, `src_${name}`); mkdirSync(d, { recursive: true }); return d; };

/** 定妆照的人物参考：两张头肩近照 */
async function personPhotos(S, ctx, p, sb, dir) {
  const pr = p.person?.portraitId ? S.db.get('SELECT asset_ids FROM portraits WHERE id=?', p.person.portraitId) : null;
  const aids = pr ? JSON.parse(pr.asset_ids || '[]').slice(0, 2) : [];
  let refs;
  if (aids.length) refs = await Promise.all(aids.map(async (aid, i) => faceCrop(S, ctx, await S.localCopy(S.asset(aid).storage_key, subDir(dir, `person_${i}`)), join(dir, `face_${i}.jpg`), '定妆照')));
  else {
    const src = await S.localCopy(sb.source.storageKey, subDir(dir, 'orig'));
    const f = await extractFrame(src, 0.5, join(dir, 'orig_face.jpg'), { width: 1080 });
    refs = [await faceCrop(S, ctx, f, join(dir, 'face_0.jpg'), '定妆照')];
  }
  return refs.length === 1 ? [refs[0], refs[0]] : refs;
}

/** 衣服图去掉人脸：从脸的下边缘往下裁（男模穿的衣服也只留衣服，免得把人换成男的）；没有脸就原图 */
async function garmentCrop(S, ctx, srcFile, out) {
  try {
    const r = await S.providers.face.detect(await S.dataUrlOfFile(srcFile), { hasFace: true });
    S.recordCost(ctx, r.cost, { kind: 'vision', note: '人脸检测（衣服图去脸）', label: '定妆照' });
    const f = [...(r.faces || [])].sort((a, b) => b.w * b.h - a.w * a.h)[0];
    if (!f || f.y + f.h > 0.6) return srcFile;
    const y0 = Math.min(0.6, f.y + f.h * 1.05);
    await ffmpeg(['-i', srcFile, '-vf', `crop=iw:trunc(ih*${(1 - y0).toFixed(4)}/2)*2:0:trunc(ih*${y0.toFixed(4)})`, '-q:v', '2', out]);
    return out;
  } catch (e) { ctx.warn(`衣服图里的人脸没处理，用原图：${e.message}`); return srcFile; }
}

/** 变装前那套的衣服图：从原片这一套出现的时间里截两张（开头离镜头近、后面全身），同样裁掉人脸；很短的只截中间一张 */
async function beforeShots(S, ctx, sb, look, dir) {
  const [a, b] = look.ranges[0]; const len = b - a;
  const src = await S.localCopy(sb.source.storageKey, subDir(dir, `before_${look.id}`));
  const ts = len > 1.5 ? [a + Math.min(0.3, len * 0.1), b - Math.min(0.6, len * 0.25)] : [a + len / 2];
  return Promise.all(ts.map(async (t, i) => garmentCrop(S, ctx, await extractFrame(src, t, join(dir, `before_${look.id}_${i}.jpg`), { width: 1080 }), join(dir, `before_${look.id}_${i}_c.jpg`))));
}

/** 造型任务：第一次做方案 + 全部定妆照；payload.only = [lookId] 时只重出那几张 */
export function stylingHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const pid = ctx.payload.projectId;
      let p = S.project(pid);
      const sb = p.storyboard;
      if (!sb?.outfitWhole || !sb.looks?.detected) return { skipped: true };
      const dir = S.tmpDir('styling');
      const prefix = S.keyPrefix(p.account_id, p.id);
      const save = (patch) => { const cur = S.project(pid).styling || {}; const next = { ...cur, ...patch }; S.updateProject(pid, { styling: next }); return next; };
      try {
        const apps = appearances(sb.looks);
        const map = p.look_map?.items || {};
        // 0. 人物头肩照、衣服图去脸都要先认一次人脸：和「想造型方案」互不依赖，现在就一起起头（D103）
        const refsJob = personPhotos(S, ctx, p, sb, dir);
        refsJob.catch(() => {}); // 错误在下面用到时抛
        const garments = new Map();
        const garmentOf = (productId) => {
          if (!garments.has(productId)) {
            const aid = S.productSnapshot(p.account_id, productId)?.assetIds?.[0];
            const job = aid ? S.localCopy(S.asset(aid).storage_key, subDir(dir, productId)).then((f) => garmentCrop(S, ctx, f, join(dir, `garment_${productId}.jpg`))) : Promise.resolve(null);
            job.catch(() => {});
            garments.set(productId, job);
          }
          return garments.get(productId);
        };
        const befores = new Map(); // 变装前那套穿原片的衣服（D104）
        const beforeOf = (lookId) => {
          const id = Number(lookId);
          if (!befores.has(id)) { const job = beforeShots(S, ctx, sb, sb.looks.items.find((x) => Number(x.id) === id), dir); job.catch(() => befores.delete(id)); befores.set(id, job); }
          return befores.get(id);
        };
        const wearing = p.styling?.looks?.length
          ? p.styling.looks.filter((x) => x.imageStatus === 'pending' && x.kind === 'product').map((x) => x.productId)
          : sb.looks.items.map((x) => map[x.id]).filter((b) => b?.kind === 'product').map((b) => b.productId);
        const keepId = (p.styling?.looks?.length ? p.styling.looks.filter((x) => x.imageStatus === 'pending' && x.kind !== 'product').map((x) => ({ id: x.lookId, role: x.role })) : sb.looks.items.filter((x) => map[x.id]?.kind !== 'product')).find((x) => x.role === '变装前')?.id;
        const warm = mapLimit([...(keepId != null ? [() => beforeOf(keepId)] : []), ...[...new Set(wearing)].map((id) => () => garmentOf(id))], 4, async (f) => { try { await f(); } catch (_) {} });
        // 1. 方案（只做一次；客户改过的文字不覆盖）
        let st = p.styling;
        if (!st?.looks?.length) {
          ctx.progress(0.05, '正在想造型方案');
          const src = await S.localCopy(sb.source.storageKey, dir);
          const firstChange = apps[1]?.start ?? sb.source.durationSec;
          const frames = [];
          for (const [t, label] of [[0.1, '原视频开头的画面'], [Math.max(0.1, firstChange - 0.15), '第一次转场前的画面']]) {
            const f = await extractFrame(src, t, join(dir, `ref_${t}.jpg`), { width: 720 });
            frames.push({ url: await S.dataUrlOfFile(f), label });
          }
          const looksIn = sb.looks.items.map((x) => {
            const b = map[x.id];
            const snap = b?.kind === 'product' ? S.productSnapshot(p.account_id, b.productId) : null;
            const r = (x.ranges || [])[0] || [0, 0];
            return { lookId: x.id, role: x.role, time: `${f2(r[0])}~${f2(r[1])}`, original: x.desc, keep: !snap && x.role === '变装前', outfit: snap ? `${snap.name}${snap.sellingPoints ? `：${snap.sellingPoints}` : ''}` : x.role === '变装前' ? x.desc : `${x.desc}（普通衣服）` };
          });
          const plan = await S.llm(ctx, 'outfitStyling', { title: sb.source?.title || p.name, looks: looksIn, firstChange, personText: '' }, { vision: true, images: frames, label: '造型方案' });
          const looks = sb.looks.items.map((x) => {
            const li = looksIn.find((y) => y.lookId === x.id);
            const s = (plan?.looks || []).find((y) => Number(y.lookId ?? y.slot) === Number(x.id)) || {};
            const b = map[x.id];
            return { lookId: x.id, role: x.role, kind: b?.kind === 'product' ? 'product' : 'plain', productId: b?.kind === 'product' ? b.productId : null, outfit: li.outfit.split('：')[0], styleText: dropImageRefs(styleTextOf(s)), imageKey: null, imageStatus: 'pending', version: 0 };
          });
          st = save({ status: 'images', scene: dropImageRefs(plan?.scene), opening: dropImageRefs(plan?.opening), looks, plannedAt: now(), confirmedAt: null });
          ctx.log(`造型方案好了：开头动作「${st.opening.slice(0, 40)}…」，背景「${st.scene.slice(0, 40)}…」`);
        }
        // 2. 定妆照参考：人物两张头肩照（指定了人物用他的照片，没指定用原片里的人）
        const refs = await refsJob;
        // 3. 每套一张定妆照（同时出 stylingConcurrency 张，默认 6）：处理所有「等着出」的；客户中途又点了重出，做完这一轮接着做（同一个任务，不并行写）
        let done = 0; let total = 0;
        const one = async (lk) => {
          const setLook = (patch) => { const cur = S.project(pid).styling; save({ looks: cur.looks.map((y) => (Number(y.lookId) === Number(lk.lookId) ? { ...y, ...patch } : y)) }); };
          setLook({ imageStatus: 'generating', error: null });
          try {
            S.precheck(S.project(pid), 0.25, '定妆照');
            const files = [...refs];
            let garment = false; let shots = 0;
            if (lk.kind === 'product') {
              const g = await garmentOf(lk.productId);
              if (g) { files.push(g); garment = true; }
            } else if (lk.role === '变装前') {
              const g = await beforeOf(lk.lookId);
              files.push(...g); shots = g.length;
            }
            const cur = S.project(pid).styling.looks.find((y) => Number(y.lookId) === Number(lk.lookId));
            const prompt = lookbookPrompt({ outfit: cur.outfit, garment, shots, styleText: cur.styleText });
            const images = []; for (const f of files) images.push({ url: await S.dataUrlOfFile(f) });
            const r = await S.providers.image.edit({ prompt, images, localFiles: files, size: '1440x2560' });
            S.recordCost(ctx, r.cost, { kind: 'image', note: `定妆照 第${lk.lookId}套`, label: '定妆照' });
            const version = (cur.version || 0) + 1;
            const key = `${prefix}/styling/look_${lk.lookId}_v${version}.jpg`;
            await S.putBuffer(key, r.buffer);
            setLook({ imageKey: key, imageStatus: 'ready', version, prompt, error: null });
          } catch (e) {
            if (e?.code === ERR.INSUFFICIENT_CREDITS || e?.code === ERR.CREDIT_CAP) { setLook({ imageStatus: 'pending' }); throw e; }
            setLook({ imageStatus: 'failed', error: String(e.message || e).slice(0, 200) });
            ctx.warn(`第 ${lk.lookId} 套定妆照没出来：${e.message}`);
          } finally { done++; ctx.progress(0.2 + 0.75 * Math.min(1, done / Math.max(1, total)), `定妆照 ${done}/${total}`); }
        };
        for (let round = 0; round < 20; round++) {
          const q = S.project(pid).styling.looks.filter((x) => x.imageStatus === 'pending');
          if (!q.length) break;
          total += q.length;
          await mapLimit(q, S.cfg.video?.stylingConcurrency ?? 6, one); // 余额不足时不再起新的，等在出的几张收完再停
        }
        await warm;
        st = save({ status: S.project(pid).styling.looks.every((x) => x.imageStatus === 'ready') ? 'ready' : 'partial' });
        // 4. 都出好了：调度任务（make）自己往下做。之前因为有几张没出来停着的，这里叫它接着做
        if (st.status === 'ready' && !st.confirmedAt && S.project(pid).settings.needStyling) S.flow.stylingReady(pid);
        return { status: st.status };
      } finally { S.rmTmp(dir); }
    },
  };
}

/** 万相一次最多收 10 张参考图 */
export const MAX_LOOK_IMAGES = 10;
/**
 * 每套用第几张定妆照：10 套以内每套一张（12-19 验收的写法不变）；超过 10 套时，后面穿同一件产品的共用前面那张，并到 10 张为止。
 * 返回 { used: 要发出去的 looks, idxOf: lookId → 第几张 }
 */
export function lookImagePlan(looks, max = MAX_LOOK_IMAGES) {
  // 从最后往前并，并到放得下为止（尽量多留几套不同的发型妆容）；和前面某一套穿同一件的才能并
  const used = [...looks]; const sameAs = new Map();
  for (let i = used.length - 1; i > 0 && used.length > max; i--) {
    const x = used[i];
    const first = x.kind === 'product' ? used.slice(0, i).find((y) => y.kind === 'product' && y.productId === x.productId) : null;
    if (first) { sameAs.set(Number(x.lookId), Number(first.lookId)); used.splice(i, 1); }
  }
  const at = (id) => used.findIndex((y) => Number(y.lookId) === id);
  return { used, idxOf: new Map(looks.map((x) => [Number(x.lookId), at(sameAs.get(Number(x.lookId)) ?? Number(x.lookId))])) };
}

/** 视频生成（整条一次）：返回候选需要的 { prompt, images }，以及核对用的 apps（每次出场）、used（每张定妆照对应的那套）；定妆照按出场顺序 @图片1 起 */
export async function wholeOutfitRequest(S, p, seg) {
  const sb = p.storyboard; const st = p.styling;
  if (!st?.looks?.length) throw new NonRetryableError(ERR.BAD_INPUT, '造型方案还没好');
  const order = st.looks.filter((x) => x.imageKey);
  if (order.length !== st.looks.length) throw new NonRetryableError(ERR.BAD_INPUT, '还有定妆照没出来');
  const { used, idxOf } = lookImagePlan(order);
  if (used.length > MAX_LOOK_IMAGES) throw new NonRetryableError(ERR.BAD_INPUT, `一条视频最多换 ${MAX_LOOK_IMAGES} 套不同的衣服，现在是 ${used.length} 套，请让几套穿同一件`);
  const apps = appearances(sb.looks).map((a) => ({ ...a, idx: idxOf.get(Number(a.lookId)) }));
  const names = used.map((x) => x.outfit);
  const first = order.find((x) => Number(x.lookId) === Number(apps[0]?.lookId));
  const prompt = wholeOutfitPrompt({ scene: st.scene, opening: st.opening, apps, names, total: seg.duration, before: first?.role === '变装前' && first.kind !== 'product' });
  const images = []; for (const x of used) images.push({ url: await S.modelUrl(x.imageKey) });
  return { prompt, images, apps, used };
}

/** 制作页展示：造型方案 + 每套定妆照 */
export async function stylingView(S, p, u) {
  const st = p.styling;
  if (!p.storyboard?.outfitWhole) return null;
  const busy = !!S.db.get("SELECT id FROM jobs WHERE project_id=? AND type='styling' AND status IN ('queued','running','waiting')", p.id);
  if (!st?.looks?.length) return { status: busy ? 'planning' : 'none', busy, waiting: false, confirmed: false, scene: '', opening: '', looks: [] };
  const looks = await Promise.all(st.looks.map(async (x) => ({
    lookId: x.lookId, role: x.role, label: x.role === '变装前' ? (x.kind === 'product' ? '变装前' : '变装前 · 和原视频一样') : `第 ${x.lookId} 套`, outfit: x.outfit, kind: x.kind,
    styleText: x.styleText, imageStatus: x.imageStatus, error: x.error || null, imageUrl: x.imageKey ? await u(x.imageKey) : null,
  })));
  return { status: st.status, busy, waiting: !!p.settings.needStyling, confirmed: !!st.confirmedAt, scene: st.scene, opening: st.opening, looks };
}

