// 「开始制作」之后的总调度（补充说明 2 §1.5）：文案 → 配音 → 一段一段做，连续自动往下做，不停下来等确认。
// 每一步做好就返回给前端；客户随时说一句只重做受影响的部分（见 routes/works.js 的 revise）。
// 花钱的生成都在这里之后（形象预览开关默认关；开着时 @ 了人/货会在看完原视频后提前生成）。
import { ERR } from '@lj/shared';
import { NonRetryableError } from '../queue/index.js';
import { latestScript, ensureNoNarrationScript, narrationOf } from './script.js';
import { musicPlan } from './compose.js';

const terminal = (st) => ['succeeded', 'failed', 'cancelled'].includes(st);

/**
 * 每段都好了之后要不要自动合成成片（P0-3）：
 * - 默认自动合成（与手动「合成成片」一致：置 finalizing + 排 finalize 任务）；
 * - 背景音乐要客户选（musicPlan.kind === 'ask'，见 compose.musicPlan / pickBgm）→ 不自动合成，留给页面提示选音乐后再点按钮；
 * - 有一段自动检查判为严重问题（脸被挡、产品不对、严重畸形）→ 不自动合成，等客户看过再决定重做还是照样合成（2026-12-23）；
 * - 已有进行中的 finalize / compose → 不重复排；
 * - trustMode 仍兼容（旧后台开关）；S.cfg.autoFinalize === false 仅供端到端测试关掉自动合成。
 * @returns {{ run: boolean, reason: 'not-ready'|'active'|'state'|'music-ask'|'qc-fail'|'disabled'|'trust'|'ready' }}
 */
export function shouldAutoFinalize(S, p, { segments = [], activeFinalize = false } = {}) {
  const segs = Array.isArray(segments) ? segments : [];
  const allReady = segs.length > 0 && segs.every((x) => x?.status === 'preview_ready');
  if (!allReady) return { run: false, reason: 'not-ready' };
  if (activeFinalize) return { run: false, reason: 'active' };
  if (p?.state && !['making', 'finalizing'].includes(p.state)) return { run: false, reason: 'state' };
  if (musicPlan(p)?.kind === 'ask') return { run: false, reason: 'music-ask' };
  if (segs.some((x) => x?.hardFail)) return { run: false, reason: 'qc-fail' };
  const trust = !!(S?.cfg?.trustMode || p?.settings?.trustMode);
  if (!trust && S?.cfg?.autoFinalize === false) return { run: false, reason: 'disabled' };
  return { run: true, reason: trust ? 'trust' : 'ready' };
}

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
      // 1.5 变装视频（2026-12-17）：原片换了几套衣服，就要几件产品。
      //     @ 的产品够 → 按顺序自动对好往下做（制作页上还能改）；不够 → 看原视频时已经裁成只做前几套（trimLooks，D102），到这里也是够的。
      //     开头那套是变装前、穿和原片一样的，不占件数（D104）。只有裁完看不出换装（一件都没 @、或裁完不到 2 秒）才停在这里等客户补，做视频的钱一分没花。
      {
        const cur = S.project(pid);
        const looks = cur.storyboard?.looks;
        if (looks?.detected && !cur.look_map?.confirmedAt) {
          const map = S.autoMapLooks(pid);
          if (map) ctx.log(`这条视频换了 ${looks.items.length} 套衣服，已按你 @ 的顺序对好每套穿哪件`);
          else {
            const have = S.mentionedProducts(cur).length;
            const need = looks.items.filter((x) => x.role !== '变装前').length;
            if (!cur.settings.needLooks) {
              S.patchSettings(pid, { needLooks: true });
              S.notify(cur.account_id, { projectId: pid, kind: 'action', title: `这条视频换了 ${looks.items.length} 套衣服，你选了 ${have} 件`, body: '衣服太少，做不出换装的效果。给每一套选好穿哪件再继续；还没开始做视频，不会扣做视频的积分。' });
            }
            ctx.progress(0.1, `等你给每套衣服选产品（需要 ${need} 件，已选 ${have} 件）`);
            ctx.waitFor('looks');
          }
        }
      }
      // 1.6 卡点变装整条一次生成（2026-12-18 D94）：先出造型方案和每套一张定妆照，都出好了直接做视频，不等客户确认（2026-12-25 用户定，D102）。
      //     有哪张没出来：自动再出一次；还不行才停下来，客户在制作页改好、都出齐后自动接着做。
      {
        const cur = S.project(pid);
        if (cur.storyboard?.outfitWhole && !cur.styling?.confirmedAt) {
          const st = cur.styling;
          const busy = S.db.get("SELECT id, status, error, error_code FROM jobs WHERE project_id=? AND type='styling' ORDER BY created_at DESC LIMIT 1", pid);
          if (!st?.looks?.length || st.looks.some((x) => x.imageStatus === 'pending' || x.imageStatus === 'generating')) {
            const fails = S.db.get("SELECT COUNT(*) n FROM jobs WHERE project_id=? AND type='styling' AND status='failed' AND created_at>?", pid, ctx.job.created_at).n;
            if (busy?.status === 'failed' && !st?.looks?.length && fails >= 2) throw new NonRetryableError(busy.error_code || ERR.PROVIDER_ERROR, busy.error || '造型方案没做出来');
            if (!busy || terminal(busy.status)) S.flow.styling(pid);
            ctx.progress(0.1, '正在出造型方案和定妆照');
            wait(5000, '出定妆照');
          }
          const bad = st.looks.filter((x) => x.imageStatus !== 'ready');
          if (bad.length && !ctx.getStep('stylingRetried')) {
            ctx.setStep('stylingRetried', true);
            ctx.log(`${bad.length} 张定妆照没出来，再出一次`);
            S.updateProject(pid, { styling: { ...st, looks: st.looks.map((x) => (x.imageStatus === 'ready' ? x : { ...x, imageStatus: 'pending', error: null })) } });
            S.flow.styling(pid);
            wait(5000, '出定妆照');
          }
          if (bad.length) {
            if (!cur.settings.needStyling) {
              S.patchSettings(pid, { needStyling: true });
              S.notify(cur.account_id, { projectId: pid, kind: 'action', title: `有 ${bad.length} 张定妆照没出来`, body: '改一下那几套的造型文字再出一次，都出好会自动接着做；还没开始做视频，不会扣做视频的积分。' });
            }
            ctx.progress(0.12, `有 ${bad.length} 张定妆照没出来，等你看一下`);
            ctx.waitFor('styling');
          }
          S.updateProject(pid, { styling: { ...st, confirmedAt: Date.now() } });
          if (cur.settings.needStyling) S.patchSettings(pid, { needStyling: false });
          ctx.log(`${st.looks.length} 张定妆照都好了，直接开始做视频`);
        }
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
      // 4. 配音：只有「这条视频里真的有人讲话」才配音（2026-12-15）。
      //    之前只看文案里有没有字，只有背景音乐的视频被 ASR 糊出一句话就会硬配音。
      const sc = latestScript(S, pid);
      const noNarration = !narrationOf(S.project(pid).storyboard).present;
      if (noNarration && sc.lines.some((l) => l.text)) {
        ctx.warn('这条视频没有人讲话，跳过配音（成片只配背景音乐）');
      } else if (!noNarration && sc.lines.some((l) => l.text) && !sc.voice?.lines?.length) { ctx.progress(0.3, '正在配音'); const j = child('voice', { quiet: true }); if (!terminal(j.status)) wait(3000, '配音'); }
      // 5. 一段一段做（每段直接出成片画面）
      ctx.progress(0.4, '正在一段一段做');
      const r = child('render', {}, `render`);
      if (!terminal(r.status)) wait(5000, '一段段做');
      // 每段都好了 → 默认自动合成成片（P0-3；评审要求「所有段出完了之后自动合成」）。
      // 例外：背景音乐要客户选（musicPlan.kind === 'ask'）时留给页面提示选音乐后再点「合成成片」；
      // 已有进行中的 finalize / compose 不重复排；trustMode 兼容。
      const cur = S.project(pid);
      const segs = S.db.all("SELECT s.status, s.idx, COALESCE(json_extract(c.qc,'$.hardFail'),0) hardFail FROM segments s LEFT JOIN candidates c ON c.id=s.chosen_candidate_id WHERE s.project_id=? ORDER BY s.idx", pid);
      const activeFin = !!(S.flow.active(pid, 'finalize') || S.flow.active(pid, 'compose'));
      const auto = shouldAutoFinalize(S, cur, { segments: segs, activeFinalize: activeFin });
      if (auto.run) {
        // 与手动「合成成片」一致：项目置 finalizing 并排 finalize 任务
        S.updateProject(pid, { state: 'finalizing' });
        try {
          S.flow.finalize(pid, {});
          ctx.progress(1, '每段都好了，正在合成成片');
        } catch (e) {
          // 自动排合成失败不能把已经做好的段搞成「没做下去」：页面仍可手动点「合成成片」
          ctx.warn?.(`自动合成没排上，可以在制作页点「合成成片」：${e.message}`);
          if (S.project(pid).state === 'finalizing') S.updateProject(pid, { state: 'making' });
          ctx.progress(1, '每段都好了');
        }
      } else if (auto.reason === 'music-ask') {
        ctx.progress(1, '每段都好了，等你选一下音乐再合成');
      } else if (auto.reason === 'qc-fail') {
        const bad = segs.filter((x) => x.hardFail).map((x) => x.idx + 1).join('、');
        ctx.warn(`第 ${bad} 段自动检查有严重问题，没有自动合成`);
        ctx.progress(1, `第 ${bad} 段可能有明显问题，等你看过再合成`);
        S.notify(cur.account_id, { projectId: pid, kind: 'action', title: `第 ${bad} 段可能有明显问题，先看一下`, body: '不满意可以重做这一段；觉得没问题就点「合成成片」。' });
      } else {
        ctx.progress(1, '每段都好了');
      }
      return { ok: true, autoFinalize: auto.run };
    },
  };
}
