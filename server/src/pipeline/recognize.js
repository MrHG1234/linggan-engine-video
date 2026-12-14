// 识别素材（2026-12-09 决定 1）：产品图 / 场景图上传后各排一个识别任务，
// 走 S.llm(..., { vision: true }) —— 它自己会查余额、按成本×2 扣积分并写 credit_ledger（明细「识别产品」/「识别场景」）。
import { now, j } from '../db/index.js';
import { ERR } from '@lj/shared';

const PROMPT = {
  scene: '这是客户要用的拍摄场景。用一句 15~40 字的中文说清：在哪、什么背景、什么光线、什么氛围。只输出这一句，不要解释。',
  product: `这是客户的产品图。请只输出 JSON：{"category":"品类","attrs":[{"k":"颜色","v":"…"},{"k":"材质","v":"…"}]}。
category 用 2~8 个字（如 粉底液 / 香薰蜡烛 / 和田玉手镯）；attrs 最多 6 项，k 用看得懂的中文（品类/颜色/材质/形状/规格/瓶身），v 一行短句；看不出来的不要编。`,
};

export function recognizeHandler(S) {
  return {
    concurrency: 2,
    async run(ctx) {
      const as = S.asset(ctx.payload.assetId);
      const kind = ctx.payload.kind === 'product' ? 'product' : 'scene';
      const dir = S.tmpDir('rec');
      try {
        const file = await S.localCopy(as.storage_key, dir);
        const { toDataUrl } = await import('@lj/media');
        const dataUrl = await toDataUrl(file, { maxEdge: 1024 });
        const out = await S.llm(ctx, kind === 'product' ? 'recognizeProduct' : 'recognizeScene', { system: kind === 'product' ? '你只输出 JSON，不要解释。' : '你只输出一句话。', user: PROMPT[kind] }, {
          vision: true, images: [dataUrl], json: kind === 'product', meta: { assetId: as.id },
          label: kind === 'scene' ? '识别场景' : '识别产品',
        });
        let desc = '', attrs = [], category = '';
        if (kind === 'product' && out && typeof out === 'object') {
          category = String(out.category || '').slice(0, 12);
          attrs = (Array.isArray(out.attrs) ? out.attrs : []).filter((x) => x && x.k && x.v).slice(0, 6)
            .map((x) => ({ k: String(x.k).slice(0, 8), v: String(x.v).slice(0, 30) }));
          desc = [category, attrs.map((x) => `${x.k}${x.v}`).join('，')].filter(Boolean).join('｜').slice(0, 120);
        } else {
          desc = String(out || '').trim().replace(/\s+/g, ' ').slice(0, 120);
        }
        const meta = { ...j(as.meta, {}), desc, category, attrs, recognizing: false, recognizedAt: now() };
        S.db.run('UPDATE assets SET meta=? WHERE id=?', meta, as.id);
        S.emit(as.account_id, { type: 'asset', assetId: as.id });
        if (kind === 'scene' && desc) {
          // 识别出来后，把还在做（没出片）的作品里引用这张图的 sceneNote 重算一次（B4）
          for (const row of S.db.all('SELECT id, settings, mentions, state FROM projects WHERE account_id=? AND deleted_at IS NULL', as.account_id)) {
            if (row.state === 'done') continue;
            const ms = j(row.mentions, {}).scenes || [];
            if (!ms.some((x) => x.id === as.id)) continue;
            const st = j(row.settings, {});
            const notes = [...new Set(ms.map((x) => {
              const a2 = S.db.get('SELECT meta FROM assets WHERE id=?', x.id);
              const d2 = j(a2?.meta, {}).desc;
              return d2 ? `场景换成「${d2}」` : '场景用客户选的那张场景图（还没认出来，先按图来）';
            }))];
            try { S.patchSettings(row.id, { sceneNote: notes.join('；').slice(0, 400) }); } catch (_) {} // 作品没了就跳过，不影响识别结果
          }
        }
        return { desc, category, attrs };
      } catch (e) {
        // 重读最新 meta 再合并（别拿旧快照把已经写进去的识别结果冲掉）
        const cur = j(S.db.get('SELECT meta FROM assets WHERE id=?', as.id)?.meta, {}) || {};
        if (!cur.desc) S.db.run('UPDATE assets SET meta=? WHERE id=?', { ...cur, recognizing: false, recognizeError: e.code || 'failed' }, as.id);
        if (e?.code === ERR.INSUFFICIENT_CREDITS) throw e; // 余额不足：停在断点，充值后继续
        ctx.warn(`识别没成功：${e.message}`);
        return { failed: true };
      } finally { S.rmTmp(dir); }
    },
  };
}
