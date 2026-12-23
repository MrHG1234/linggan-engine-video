// 任务类型 → 处理器
import { planKeywordsHandler } from './keywords.js';
import { findHandler } from './find.js';
import { analyzeHandler } from './analyze.js';
import { lookbookHandler, portraitHandler, voiceCloneHandler } from './assets.js';
import { renderHandler, renderSegmentHandler, segmentPostHandler, finalizeHandler } from './render.js';
import { scriptHandler } from './script.js';
import { voiceHandler, composeHandler } from './compose.js';
import { makeFlow } from './flow.js';
import { makeHandler } from './make.js';
import { saveLocalHandler } from './storage-life.js';
import { fetchSourceHandler, prefetchBenchmarkHandler } from './fetch-source.js';
import { recognizeHandler } from './recognize.js';
import { detectVideoTypeHandler } from './video-type.js';
import { ERR } from '@lj/shared';

import { stylingHandler } from './outfit-whole.js';
export { CUSTOMER_JOB_LABELS as JOB_LABELS } from '../customer-text.js';

export function makeHandlers(S) {
  S.flow = makeFlow(S);
  const raw = {
    plan_keywords: planKeywordsHandler(S), find_benchmarks: findHandler(S), analyze_benchmark: analyzeHandler(S),
    lookbook: lookbookHandler(S), portrait: portraitHandler(S), render: renderHandler(S), render_segment: renderSegmentHandler(S), segment_post: segmentPostHandler(S), finalize: finalizeHandler(S),
    write_script: scriptHandler(S), voice: voiceHandler(S), compose: composeHandler(S), make: makeHandler(S), voice_clone: voiceCloneHandler(S), save_local: saveLocalHandler(S), fetch_source: fetchSourceHandler(S), prefetch_benchmark: prefetchBenchmarkHandler(S), recognize_asset: recognizeHandler(S), styling: stylingHandler(S), detect_video_type: detectVideoTypeHandler(S),
  };
  const out = {};
  for (const [type, h] of Object.entries(raw)) {
    out[type] = {
      concurrency: h.concurrency,
      async run(ctx) {
        let r;
        try { r = await h.run(ctx); }
        catch (e) {
          // 逐笔余额检查不通过：停在断点（已做好的保留），作品显示「余额不足，充值后继续」，充值后自动续做
          if (e?.code === ERR.INSUFFICIENT_CREDITS) {
            if (ctx.job.project_id) { try { S.patchSettings(ctx.job.project_id, { needCredits: true }); } catch (_) {} }
            if (!ctx.job.parent_id) S.notify(ctx.job.account_id, { projectId: ctx.job.project_id, kind: 'action', title: '余额不足，充值后继续', body: '已经做好的部分都保留着，充值后会从这里自动接着做。' });
            ctx.waitFor('credits');
          }
          throw e;
        }
        try { await S.flow.after(type, ctx.job, r); } catch (e) { ctx.warn(`自动推进下一步失败：${e.message}`); }
        return r;
      },
    };
  }
  return out;
}
