// 流程编排（补充说明 2，2026-11-29；2026-12-08 拍板 P4 改成先确认再开跑）：用户只做判断和选择，其余系统自动做。
//   点「一键做爆款」→ 找爆款（找到一条显示一条）→ 用户「用这条做」（确认短页，不花钱、可换一条）
//   → 用户「就按这个做」→ 看原视频 → 文案 → 配音 → 一段段做（make 任务连续自动做）→ 合成成片（完成通知）
// 随时说一句只重做受影响的部分；全部暂停只拦新提交。
import { AppError, ERR } from '@lj/shared';
import { j } from '../db/index.js';
import { latestScript, ensureNoNarrationScript, narrationOf } from './script.js';
import { segRow, segVoiceHash } from './render.js';

export function makeFlow(S) {
  const { queue, db } = S;
  const active = (projectId, type) => db.get("SELECT * FROM jobs WHERE project_id=? AND type=? AND status IN ('queued','running','waiting') AND parent_id IS NULL ORDER BY created_at DESC LIMIT 1", projectId, type);
  const activeBenchmark = (projectId, types, benchmarkId) => db.get(
    `SELECT * FROM jobs WHERE project_id=? AND type IN (${(types || []).map(() => '?').join(',')}) AND status IN ('queued','running','waiting') AND parent_id IS NULL AND json_extract(payload,'$.benchmarkId')=? ORDER BY created_at DESC LIMIT 1`,
    projectId, ...(types || []), benchmarkId,
  );
  const start = (p, type, payload = {}, opts = {}) => {
    const ex = active(p.id, type);
    if (ex && !opts.allowParallel) return queue.get(ex.id);
    return queue.enqueue({ type, accountId: p.account_id, projectId: p.id, payload: { projectId: p.id, ...payload }, maxAttempts: opts.maxAttempts ?? 3, idempotencyKey: opts.key || null });
  };
  const flow = {
    active,
    /** 某条对标正在进行的取原片/预取任务（同一 benchmarkId 才算，避免不同对标互相顶掉） */
    activeBenchmark,
    keywords: (pid) => start(S.project(pid), 'plan_keywords'),
    find: (pid, payload = {}) => {
      const p = S.project(pid);
      if (!(p.keywords || []).length) throw new AppError(ERR.BAD_INPUT, '请先生成搜索词');
      S.setFindProgress(pid, { status: 'queued', text: '准备开始找对标', risk: null, seen: 0, opened: 0, picked: 0, usedKeywords: [] });
      return start(p, 'find_benchmarks', payload, { maxAttempts: 2 });
    },
    /** 客户确认了要做哪条对标 → 下载并看懂原片 */
    analyze: (pid, benchmarkId, { retry = false } = {}) => {
      const p = S.project(pid);
      const ex = active(pid, 'analyze_benchmark');
      if (ex && ex.payload && j(ex.payload).benchmarkId !== benchmarkId) queue.cancel(ex.id);
      return start(p, 'analyze_benchmark', { benchmarkId }, { key: `${pid}:analyze:${benchmarkId}:${p.updated_at}${retry ? `:retry${Date.now()}` : ''}` });
    },
    /** 识别一张素材（产品图 / 场景图）：扣积分、明细写「识别产品 / 识别场景」 */
    // 同一张图已有进行中的识别（含等充值的）就复用，不重复排、不重复扣
    recognize: (assetId, kind) => {
      const ex = db.get("SELECT id FROM jobs WHERE type='recognize_asset' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.assetId')=? LIMIT 1", assetId);
      if (ex) return queue.get(ex.id);
      return queue.enqueue({ type: 'recognize_asset', accountId: S.asset(assetId).account_id, payload: { assetId, kind }, idempotencyKey: `${assetId}:rec:${kind}:${Date.now()}` });
    },
    /** 进入确认要求页时把这条原视频存下来（不扣积分；开工时直接复用） */
    fetchSource: (pid, benchmarkId) => start(S.project(pid), 'fetch_source', { benchmarkId }, { maxAttempts: 2 }),
    /** 找完对标后后台预取原视频 + 封面：每条对标独立排队，不占用/顶掉确认页的 fetch_source */
    prefetchBenchmark: (pid, benchmarkId) => {
      const p = S.project(pid);
      const ex = activeBenchmark(pid, ['fetch_source', 'prefetch_benchmark'], benchmarkId);
      if (ex) return queue.get(ex.id);
      return queue.enqueue({ type: 'prefetch_benchmark', accountId: p.account_id, projectId: pid, payload: { projectId: pid, benchmarkId }, maxAttempts: 2 });
    },
    /** 补排缺失的预取（老作品 / 上次失败后重开列表时调用；已失败的不自动重试，避免死循环） */
    prefetchMissing(pid) {
      const p = S.project(pid);
      if (!S.useRedfox?.(p.platform || 'douyin')) return 0;
      const rows = db.all("SELECT id, item FROM benchmarks WHERE project_id=? AND status IN ('candidate','found','selected')", pid);
      let n = 0;
      for (const r of rows) {
        const it = j(r.item, {}) || {};
        if (it.saved?.key || it.sourceKey || it.saved?.failed) continue;
        if ((it.platform || 'douyin') !== 'douyin') continue;
        if (activeBenchmark(pid, ['fetch_source', 'prefetch_benchmark'], r.id)) continue;
        flow.prefetchBenchmark(pid, r.id);
        n++;
      }
      return n;
    },
    /**
     * 识别视频类型（D100）：只认确认页上选中的那一条、原视频已经存好、还没认过的；同一条对标只排一次。
     * 不扣积分（平台承担），VIDEO_TYPE_AUTO=off 关掉。
     */
    detectVideoType(pid, benchmarkId) {
      if (S.cfg.videoTypeAuto === false) return null;
      const p = S.project(pid);
      const bm = db.get('SELECT item, status FROM benchmarks WHERE id=? AND project_id=?', benchmarkId, pid);
      if (!bm || bm.status !== 'selected' || p.selected_benchmark_id !== benchmarkId) return null;
      const it = j(bm.item, {}) || {};
      if (it.videoTypeAuto?.key || !(it.saved?.key || it.sourceKey)) return null;
      const ex = activeBenchmark(pid, ['detect_video_type'], benchmarkId);
      if (ex) return queue.get(ex.id);
      return queue.enqueue({ type: 'detect_video_type', accountId: p.account_id, projectId: pid, payload: { projectId: pid, benchmarkId }, maxAttempts: 2, idempotencyKey: `vtype:${benchmarkId}` });
    },
    lookbook: (pid) => start(S.project(pid), 'lookbook'),
    script: (pid) => start(S.project(pid), 'write_script'),
    voice: (pid, payload = {}) => start(S.project(pid), 'voice', payload),
    /** 一段一段做（每段直接出成片画面） */
    render: (pid, payload = {}) => start(S.project(pid), 'render', payload, { maxAttempts: 2 }),
    /** 单段重做 */
    rerenderSegment: (pid, segmentId, payload = {}) => {
      const p = S.project(pid);
      const ex = db.get("SELECT id FROM jobs WHERE type='render_segment' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.segmentId')=?", segmentId);
      if (ex) queue.cancel(ex.id);
      return queue.enqueue({ type: 'render_segment', accountId: p.account_id, projectId: pid, payload: { projectId: pid, segmentId, quality: 'preview', ...payload } });
    },
    segmentPost: (pid, segmentId, candidateId) => {
      const p = S.project(pid);
      // 同一版已经在排队 / 在做（不管是不是别的任务排的）→ 不重复排，避免对同一份配音扣两次
      const ex = db.get("SELECT id FROM jobs WHERE type='segment_post' AND status IN ('queued','running','waiting') AND json_extract(payload,'$.candidateId')=? ORDER BY created_at DESC LIMIT 1", candidateId);
      if (ex) return queue.get(ex.id);
      return queue.enqueue({ type: 'segment_post', accountId: p.account_id, projectId: pid, payload: { projectId: pid, segmentId, candidateId }, idempotencyKey: `post:${candidateId}:${Date.now()}` });
    },
    /**
     * 停掉本作品正在进行的找爆款（客户在「找到一条显示一条」的列表里先选好了）。
     * 除取消任务外，还要尽力通知客户端 find.end，释放「同一个抖音号同时只允许一个找对标会话」的锁。
     */
    stopFind: (pid) => {
      const p = S.project(pid);
      const rows = db.all("SELECT * FROM jobs WHERE project_id=? AND type IN ('plan_keywords','find_benchmarks') AND status IN ('queued','running','waiting') AND parent_id IS NULL", pid);
      for (const job of rows) {
        queue.cancel(job.id);
        if (job.type === 'find_benchmarks') {
          // 红狐通道：只清掉服务端的会话状态，不用通知客户端
          if (S.useRedfox?.(p.platform || 'douyin')) { S.redfox.call(job.id, 'find.end').catch(() => {}); continue; }
          // 不 await：客户端离线时 bridge 会等一会儿，不能卡住接口
          S.bridge.call(p.account_id, 'find.end', { platform: p.platform || 'douyin', accountId: (j(job.payload) || {}).platformAccountId || null, sessionId: job.id }, { jobId: job.id, timeoutMs: 30000 }).catch(() => {});
        }
      }
      return rows.length;
    },
    /** 合成成片：对齐最新配音的嘴型 → 拼接 + 配音 + 字幕 + 导出 */
    finalize: (pid, payload = {}) => start(S.project(pid), 'finalize', payload, { maxAttempts: 2 }),
    compose: (pid, options = {}) => start(S.project(pid), 'compose', { options }, { maxAttempts: 2 }),
    /** 开始制作：建好作品，文案 → 配音 → 一段一段做，连续自动往下做 */
    make: (pid) => start(S.project(pid), 'make', {}, { maxAttempts: 2 }),
    /** 形象预览：只在 @ 了人物或产品（或开始制作时由系统确定替换目标）后生成；开关默认关（拍板 M2） */
    lookbookIfReady(pid) {
      if (!S.cfg.lookbook?.enabled) return null;
      const p = S.project(pid);
      if (!p.storyboard || p.lookbook?.key || active(pid, 'lookbook')) return null;
      if (!(p.person?.portraitId || p.product?.assetIds?.length || p.product?.productId)) return null;
      return flow.lookbook(pid);
    },
    /** 卡点变装整条生成：出造型方案 / 定妆照（已有在跑的就复用；它做完一轮会接着处理新标成「等着出」的） */
    styling(pid) {
      const ex = db.get("SELECT * FROM jobs WHERE project_id=? AND type='styling' AND status IN ('queued','running','waiting') ORDER BY created_at DESC LIMIT 1", pid);
      if (ex) return queue.get(ex.id);
      return start(S.project(pid), 'styling', {}, { maxAttempts: 2 });
    },
    /** 定妆照补齐了（或客户点了接着做）：停在 wait_reason='styling' 的调度任务接着往下做（没在等就补排一个） */
    stylingReady(pid) {
      const waiting = db.all("SELECT id FROM jobs WHERE project_id=? AND status='waiting' AND wait_reason='styling'", pid);
      for (const jb of waiting) queue.resume(jb.id);
      const p = S.project(pid);
      if (!waiting.length && p.state === 'making' && !active(pid, 'make') && !active(pid, 'render')) flow.make(pid);
    },
    /** 变装视频：客户选好了每套穿哪件，接着往下做（停在 wait_reason='looks' 的调度任务恢复；没在等就补排一个） */
    looksReady(pid) {
      const waiting = db.all("SELECT id FROM jobs WHERE project_id=? AND status='waiting' AND wait_reason='looks'", pid);
      for (const jb of waiting) queue.resume(jb.id);
      const p = S.project(pid);
      if (!waiting.length && p.state === 'making' && !active(pid, 'make') && !active(pid, 'render')) flow.make(pid);
    },
    pause(pid) { S.patchSettings(pid, { paused: true }); },
    resume(pid) {
      S.patchSettings(pid, { paused: false });
      for (const jb of db.all("SELECT id FROM jobs WHERE project_id=? AND status='waiting' AND wait_reason='paused'", pid)) queue.resume(jb.id);
      for (const r of db.all("SELECT id FROM segments WHERE project_id=? AND status='paused'", pid)) db.run("UPDATE segments SET status='pending' WHERE id=?", r.id);
    },
    /** 配音变了：已做好的段，如果这段的配音变了，就重新对口型、配声（便宜，自动做） */
    refreshStalePreviews(pid) {
      const sc = latestScript(S, pid);
      for (const r of db.all('SELECT id FROM segments WHERE project_id=? ORDER BY idx', pid)) {
        const s = segRow(S, r.id);
        if (!s.chosen_candidate_id || !['preview_ready'].includes(s.status)) continue;
        const c = db.get('SELECT voice_hash FROM candidates WHERE id=?', s.chosen_candidate_id);
        if (c && c.voice_hash !== segVoiceHash(sc, s)) flow.segmentPost(pid, s.id, s.chosen_candidate_id);
      }
    },
    /** 任务成功后的自动推进（只推进便宜、可随时改的步骤） */
    async after(type, job, result) {
      const pid = job.project_id;
      if (!pid || job.parent_id) return;
      let p;
      try { p = S.project(pid); } catch { return; }
      if (type === 'plan_keywords' && p.auto_mode && p.state === 'finding') flow.find(pid); // 客户已经选好了就别再开找对标
      // find_benchmarks 之后不自动选：客户点「用这条做」；花钱的生成都在「开始制作」之后（形象预览除外）
      if (type === 'analyze_benchmark') flow.lookbookIfReady(pid);
      // D100：确认页上选中的原视频存好了 → 识别视频类型（开工以后的由看原视频那一步补认）
      if ((type === 'fetch_source' || type === 'prefetch_benchmark') && p.state === 'ready') {
        const pl = typeof job.payload === 'string' ? j(job.payload, {}) : (job.payload || {});
        if (pl?.benchmarkId) flow.detectVideoType(pid, pl.benchmarkId);
      }
      if (type === 'write_script') {
        // 只有背景音乐的视频（没人讲话）不排配音：成片只配音乐（2026-12-15）
        if (!narrationOf(p.storyboard).present) ensureNoNarrationScript(S, pid);
        else flow.voice(pid);
      }
      if (type === 'voice') flow.refreshStalePreviews(pid);
    },
  };
  return flow;
}
