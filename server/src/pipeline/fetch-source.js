// 下载并保存对标原视频（2026-12-09 19:19 更正）：客户在 09 屏点「用这条做」进入确认要求页时才下载。
// 只下载 + 上传 source.mp4 和 cover.jpg（不切镜头、不调 AI、不扣积分），存到 bm_{item.id}/，写 benchmarks.item.saved。
import { now, j } from '../db/index.js';
import { ERR } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';

/** 客户端回来的对标信息里不收存储相关字段（sourceKey / saved 只能由服务端写） */
export const stripAgentItem = (it) => { if (!it || typeof it !== 'object') return {}; const { sourceKey, saved, reuse, ...rest } = it; return rest; };
/** 客户端回来的存储路径必须在本作品目录下 */
export const ownKey = (key, prefix) => typeof key === 'string' && key.startsWith(`${prefix}/`) && !key.includes('..');

/**
 * 找对标落库后的后台预取：把原视频 + 封面转存到自己的存储，列表/详情可直接站内播放。
 * 不扣积分、不调 AI、不阻塞出列表；失败只记一笔 failed，不把客户看不懂的上游报错抛成失败任务。
 */
export function prefetchBenchmarkHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const bm = S.db.get('SELECT id, item FROM benchmarks WHERE id=? AND project_id=?', ctx.payload.benchmarkId, p.id);
      if (!bm) return { skipped: 'gone' };
      const item = j(bm.item, {}) || {};
      if (item.saved?.key || item.sourceKey) return { skipped: 'ready' };
      if (typeof S.useRedfox !== 'function' || !S.useRedfox(item.platform || p.platform || 'douyin')) return { skipped: 'provider' };
      // 用户已经进入确认页在存同一条：不抢着下第二遍
      const busy = S.flow?.activeBenchmark?.(p.id, ['fetch_source'], bm.id);
      if (busy) return { skipped: 'fetch_source' };
      const prefix = `${S.keyPrefix(p.account_id, p.id)}/bm_${item.id}`;
      patchBenchmarkItem(S, bm.id, (cur) => (cur.saved?.key ? null : { ...cur, saved: { ...(cur.saved || {}), downloading: true, at: now(), tries: cur.saved?.tries || 0 } }));
      S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['benchmarks'] });
      ctx.progress(0.05, '准备原视频');
      try {
        const rf = await S.redfox.downloadToStorage(item, prefix, S.storage, { onProgress: (x) => x?.text && ctx.progress(0.05 + 0.9 * (x.ratio || 0), x.text) });
        const saved = { key: rf.key, coverKey: rf.coverKey || null, at: now(), via: 'redfox' };
        patchBenchmarkItem(S, bm.id, (cur) => ({ ...cur, ...stripAgentItem(rf.item), saved }));
        S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['benchmarks'] });
        ctx.progress(1, '原视频已经存好');
        return { saved };
      } catch (e) {
        patchBenchmarkItem(S, bm.id, (cur) => (cur.saved?.key ? null : { ...cur, saved: { failed: true, at: now(), tries: (cur.saved?.tries || 0) + 1 } }));
        S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['benchmarks'] });
        ctx.warn(`原视频暂时没存下来：${e.message}`);
        return { failed: true };
      }
    },
  };
}

export function fetchSourceHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const p = S.project(ctx.payload.projectId);
      const bm = S.db.get('SELECT * FROM benchmarks WHERE id=? AND project_id=?', ctx.payload.benchmarkId, p.id);
      if (!bm) throw Object.assign(new Error('这条对标不在了'), { code: ERR.BAD_INPUT });
      const item = j(bm.item, {});
      if (item.saved?.key) return { saved: item.saved, reused: true };
      const prefix = `${S.keyPrefix(p.account_id, p.id)}/bm_${item.id}`;
      ctx.progress(0.1, '正在存原视频');
      // 「再做一条」：上一条存过同一份原片，复制过来就行，不重新下载（D103）
      if (item.reuse) {
        const { reuseSource } = await import('./reuse.js');
        const saved = await reuseSource(S, ctx, p, bm, item, prefix);
        if (saved) { S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['benchmarks'] }); ctx.progress(1, '原视频已经存好'); return { saved }; }
      }
      let r;
      // 红狐主通道：服务端直接拿无水印原片 → 必要时转 1080p H.264 → 直传存储（不用客户端、不用扫码）；失败再回退客户端
      if (typeof S.useRedfox === 'function' && S.useRedfox(item.platform || 'douyin')) {
        try {
          const rf = await S.redfox.downloadToStorage(item, prefix, S.storage, { onProgress: (x) => x?.text && ctx.progress(0.1 + 0.8 * (x.ratio || 0), x.text) });
          const saved = { key: rf.key, coverKey: rf.coverKey || null, at: now(), via: 'redfox' };
          patchBenchmarkItem(S, bm.id, (cur) => ({ ...cur, ...stripAgentItem(rf.item), saved }));
          S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['benchmarks'] });
          ctx.log(`原视频已存好（红狐无水印${rf.transcoded ? '，已转成 1080p' : ''}）`);
          ctx.progress(1, '原视频已经存好');
          return { saved };
        } catch (e) {
          ctx.warn(`红狐下载原视频失败：${e.message}`);
          if (!S.bridge.status(p.account_id).online) {
            markSavedFailed(S, p.id, bm.id);
            throw new NonRetryableError(ERR.PROVIDER_ERROR, '原视频暂时没下载下来，开始做时会再试一次');
          }
          ctx.log('改用电脑客户端下载原视频');
        }
      }
      try {
        r = await S.bridge.call(p.account_id, 'media.download', { platform: item.platform || 'douyin', item, prefix },
          { jobId: ctx.job.id, timeoutMs: 15 * 60e3, offlineGraceMs: 60000, idempotencyKey: `${ctx.job.id}:dl` });
      } catch (e) {
        // 下载失败只记一笔：09b 用流程图原句兜底，开工时回退到客户端下载
        markSavedFailed(S, p.id, bm.id);
        throw e;
      }
      const own = S.keyPrefix(p.account_id, p.id);
      if (!ownKey(r?.key, own) || (r.coverKey && !ownKey(r.coverKey, own))) {
        markSavedFailed(S, p.id, bm.id);
        throw new NonRetryableError(ERR.BAD_INPUT, '原视频的存储路径不对，开始做时会重新下载');
      }
      const saved = { key: r.key, coverKey: r.coverKey || null, at: now() };
      // M5：写回前重读最新 item 再合并（analyze 可能同时写了分析字段）
      patchBenchmarkItem(S, bm.id, (cur) => ({ ...cur, ...stripAgentItem(r.item), saved }));
      S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['benchmarks'] });
      ctx.progress(1, '原视频已经存好');
      return { saved };
    },
  };
}

/**
 * 改 benchmarks.item 的唯一入口（M5）：在事务里重读最新 item → fn(cur) → 写回，避免拿旧快照整体覆盖。
 * fn 返回 null/undefined 表示不改。返回写回后的 item（没找到对标返回 null）。
 */
export function patchBenchmarkItem(S, benchmarkId, fn) {
  return S.db.tx(() => {
    const row = S.db.get('SELECT item FROM benchmarks WHERE id=?', benchmarkId);
    if (!row) return null;
    const cur = j(row.item, {}) || {};
    const next = fn(cur);
    if (!next) return cur;
    S.db.run('UPDATE benchmarks SET item=? WHERE id=?', next, benchmarkId);
    return next;
  });
}

/** 下载失败：只记一笔失败，09b 用流程图原句兜底（开工时回退客户端下载） */
export function markSavedFailed(S, projectId, benchmarkId) {
  if (!S.db.get('SELECT id FROM benchmarks WHERE id=? AND project_id=?', benchmarkId, projectId)) return;
  patchBenchmarkItem(S, benchmarkId, (cur) => (cur.saved?.key ? null : { ...cur, saved: { failed: true, at: now(), tries: (cur.saved?.tries || 0) + 1 } }));
  S.emit(S.project(projectId).account_id, { type: 'project', projectId, fields: ['benchmarks'] });
}
