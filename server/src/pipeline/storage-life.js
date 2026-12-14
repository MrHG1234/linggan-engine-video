// 存储（补充说明 2 §7）：作品在服务器保存 15 天、到期前 3 天提醒下载；成片完成时客户端自动存到本地文件夹。
import { now, j } from '../db/index.js';
import { ERR } from '@lj/shared';
import { patchBenchmarkItem } from './fetch-source.js';

/** 成片自动存到本地：客户端不在线就等它上线（最多等到作品过期） */
export function saveLocalHandler(S) {
  return {
    concurrency: 3,
    async run(ctx) {
      const r = S.db.get('SELECT * FROM renders WHERE id=?', ctx.payload.renderId);
      if (!r || r.status !== 'succeeded' || r.local_path) return { skipped: true };
      const p = S.project(r.project_id);
      if (p.expires_at && p.expires_at < now()) return { expired: true };
      if (!S.bridge.status(p.account_id).online) ctx.yield(S.cfg.providerMode === 'mock' ? 2000 : 60000, '等电脑客户端上线后自动存到本地');
      try {
        const res = await S.bridge.call(p.account_id, 'file.saveLocal', { url: await S.url(r.video_key, 3600), filename: `${p.name}-第${r.version}版.mp4` }, { jobId: ctx.job.id, timeoutMs: 15 * 60e3, offlineGraceMs: 20000, idempotencyKey: `${ctx.job.id}:save` });
        S.db.run('UPDATE renders SET local_path=? WHERE id=?', res.path, r.id);
        S.emit(p.account_id, { type: 'project', projectId: p.id, fields: ['renders'] });
        return { path: res.path };
      } catch (e) {
        if (e.code === ERR.AGENT_OFFLINE) ctx.yield(60000, '等电脑客户端上线');
        throw e;
      }
    },
  };
}

/** 到期提醒 + 过期清理（启动时跑一次，之后每小时一次） */
export function sweepRetention(S, t = now()) {
  const { db, cfg } = S;
  const remindMs = (cfg.remindBeforeDays || 3) * 86400e3;
  let reminded = 0, expired = 0;
  for (const p of db.all("SELECT id, account_id, name, expires_at FROM projects WHERE state='done' AND deleted_at IS NULL AND expires_at IS NOT NULL AND reminded_at IS NULL AND expires_at>? AND expires_at-?<=?", t, t, remindMs)) {
    const days = Math.max(1, Math.ceil((p.expires_at - t) / 86400e3));
    const saved = db.get('SELECT local_path FROM renders WHERE project_id=? AND local_path IS NOT NULL LIMIT 1', p.id);
    S.notify(p.account_id, { projectId: p.id, kind: 'action', title: `「${p.name}」还有 ${days} 天到期，记得下载`, body: saved ? '这条已经存到你电脑上了；服务器上的会在到期后清理。' : '服务器保存 15 天，到期后会清理，先下载到电脑上吧。' });
    db.run('UPDATE projects SET reminded_at=? WHERE id=?', t, p.id);
    reminded++;
  }
  for (const p of db.all("SELECT id, account_id FROM projects WHERE state='done' AND expires_at IS NOT NULL AND expires_at<=?", t)) {
    // 清理服务器上的文件（本地已保存的不受影响）；确认页下载过的原视频（saved.key / coverKey）一起删
    if (S.storage.kind === 'local') { try { S.storage.removePrefix?.(S.keyPrefix(p.account_id, p.id)); } catch (_) {} }
    else {
      for (const r of db.all('SELECT video_key, srt_key, script_key, cover_key FROM renders WHERE project_id=?', p.id)) for (const k of Object.values(r)) if (k) S.storage.remove(k).catch(() => {});
      for (const bm of db.all('SELECT id, item FROM benchmarks WHERE project_id=?', p.id)) {
        const sv = j(bm.item, {}).saved;
        for (const k of [sv?.key, sv?.coverKey]) if (k) S.storage.remove(k).catch(() => {});
      }
    }
    db.run("UPDATE renders SET status='expired' WHERE project_id=? AND status='succeeded'", p.id);
    db.run("UPDATE projects SET state='expired', updated_at=? WHERE id=?", t, p.id);
    expired++;
  }
  // 没用上的原视频（在确认页存过、但没开工 / 作品没在做）：下载满保留期就删掉文件和记录
  let cleaned = 0;
  const keepStates = ['making', 'finalizing', 'done'];
  for (const bm of db.all("SELECT b.id, b.project_id, b.item, p.state, p.account_id FROM benchmarks b JOIN projects p ON p.id=b.project_id")) {
    const sv = j(bm.item, {}).saved;
    if (!sv?.key || !sv.at) continue;
    if (keepStates.includes(bm.state) || bm.state === 'expired' || bm.state === 'deleted') continue; // 在做的、已完成、已过期的都按作品保留期那段清理
    if (t - sv.at < (cfg.retentionDays || 15) * 86400e3) continue;
    for (const k of [sv.key, sv.coverKey]) if (k) S.storage.remove(k).catch(() => {});
    patchBenchmarkItem(S, bm.id, (cur) => { const n = { ...cur }; delete n.saved; return n; });
    cleaned++;
  }
  return { reminded, expired, cleaned };
}
