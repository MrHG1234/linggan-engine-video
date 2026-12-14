// 「开始制作」之后的总调度（补充说明 2 §1.5）：文案 → 配音 → 一段一段做，连续自动往下做，不停下来等确认。
// 每一步做好就返回给前端；客户随时说一句只重做受影响的部分（见 routes/works.js 的 revise）。
// 花钱的生成都在这里之后（形象预览开关默认关；开着时 @ 了人/货会在看完原视频后提前生成）。
import { ERR } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';
import { latestScript } from './script.js';

const terminal = (st) => ['succeeded', 'failed', 'cancelled'].includes(st);

export function makeHandler(S) {
  return {
    concurrency: 6,
    async run(ctx) {
      const pid = ctx.payload.projectId;
      const p = S.project(pid);
      const wait = (ms, why) => ctx.yield(S.cfg.providerMode === 'mock' ? 400 : ms, why);
      // 子任务：同一个 make 任务里只建一次（幂等）；失败就把原因带出来
      const child = (type, payload = {}, key = type) => {
        const c = ctx.enqueueChild({ type, payload: { projectId: pid, ...payload }, idempotencyKey: `${ctx.job.id}:${key}`, maxAttempts: 3 });
        const j = S.queue.get(c.id);
        if (j.status === 'failed') throw new NonRetryableError(j.error_code || ERR.PROVIDER_ERROR, j.error || '没做完');
        return j;
      };
      // 1. 确认后才开始看原视频（客户点了「就按这个做」才有这一步）
      if (!p.storyboard) {
        const a = S.flow.active(pid, 'analyze_benchmark');
        if (!p.selected_benchmark_id && !a) throw new NonRetryableError(ERR.BAD_INPUT, '还没选要做的视频');
        if (!a) {
          const last = S.db.get("SELECT status, error, error_code FROM jobs WHERE project_id=? AND type='analyze_benchmark' ORDER BY created_at DESC LIMIT 1", pid);
          if (last?.status === 'failed') throw new NonRetryableError(last.error_code || ERR.PROVIDER_ERROR, last.error);
          S.flow.analyze(pid, p.selected_benchmark_id);
        }
        ctx.progress(0.05, '正在看原视频');
        wait(3000, '等原视频处理好');
      }
      // 2. 形象预览：开关开着才出（点了开始制作即视为确认）；开关默认关，记成 skipped 直接往下走
      if (!S.cfg.lookbook?.enabled) {
        if (!['confirmed', 'skipped'].includes(p.lookbook?.status)) S.updateProject(pid, { lookbook: { ...S.project(pid).lookbook, status: 'skipped' } });
      } else if (p.lookbook?.status !== 'confirmed') {
        const running = S.flow.active(pid, 'lookbook');
        if (running) wait(3000, '等形象预览');
        if (!p.lookbook?.key) { const j = child('lookbook'); if (!terminal(j.status)) wait(3000, '形象预览'); }
        S.updateProject(pid, { lookbook: { ...S.project(pid).lookbook, status: 'confirmed', confirmedAt: Date.now() } });
      }
      // 3. 文案（好了立即返回）
      if (!latestScript(S, pid)) { ctx.progress(0.15, '正在写文案'); const j = child('write_script'); if (!terminal(j.status)) wait(3000, '写文案'); }
      // 4. 配音（好了立即返回）
      const sc = latestScript(S, pid);
      if (sc.lines.some((l) => l.text) && !sc.voice?.lines?.length) { ctx.progress(0.3, '正在配音'); const j = child('voice', { quiet: true }); if (!terminal(j.status)) wait(3000, '配音'); }
      // 5. 一段一段做（每段直接出成片画面）
      ctx.progress(0.4, '正在一段一段做');
      const r = child('render', {}, `render`);
      if (!terminal(r.status)) wait(5000, '一段段做');
      // 信任模式（后台开关，界面不上）：每段都好了直接合成成片
      if (S.cfg.trustMode || S.project(pid).settings.trustMode) S.flow.finalize(pid, {});
      ctx.progress(1, '每段都好了');
      return { ok: true };
    },
  };
}
