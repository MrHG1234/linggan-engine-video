// 组装服务：DB、队列、provider、流水线、路由。index.js 负责启动；测试可直接 createApp()。
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadConfig, ROOT } from './config.js';
import { openDb, j } from './db/index.js';
import { JobQueue, Worker } from './queue/index.js';
import { makeAuth } from './auth/index.js';
import { makeBilling, migrateCreditScale } from './billing/index.js';
import { makeBridge } from './agent-bridge/index.js';
import { makeProviders } from './providers/index.js';
import { makeServices } from './services.js';
import { makeHandlers } from './pipeline/index.js';
import { registerRoutes } from './routes/index.js';
import { AppError, ERROR_TEXT } from '@lj/shared';
import { customerError } from './customer-text.js';
import { setBinaries } from '@lj/media';

export async function createApp(overrides = {}, { startWorker = true, logger = false } = {}) {
  const cfg = loadConfig(overrides);
  setBinaries({ ffmpeg: cfg.ffmpegPath || undefined, ffprobe: cfg.ffprobePath || undefined });
  const db = openDb(cfg.dataDir, { filename: overrides.dbFile || 'app.db' });
  const queue = new JobQueue(db);
  const notify = (accountId, n) => services?.notify(accountId, n);
  const billing = makeBilling(db, cfg, { onLowBalance: (aid, bal) => notify(aid, { kind: 'billing', title: '积分余额不足', body: `当前余额 ${Math.floor(bal)} 积分，生成任务可能会被暂停` }) });
  const auth = makeAuth(db, cfg, billing);
  // 1 元 = 100 积分：老账号余额一次性 ×10 —— 默认不跑，只有 MIGRATE_CREDIT_X10=1 才执行（保护真实数据）
  if (cfg.migrateCreditX10) migrateCreditScale(db, cfg);
  const bridge = makeBridge(db);
  const providers = makeProviders(cfg);
  let services = null;
  services = makeServices({ cfg, db, queue, billing, bridge, providers });
  const handlers = makeHandlers(services);
  // 一次性（可重复）：把老作品 extraAll 里的场景句挪进 sceneNote（P0-4）
  try { services.repairSceneNote(); services.repairWorkNames(); } catch (e) { app.log?.warn?.(`老数据修复跳过：${e.message}`); }
  // 充值后：所有因余额不足停下的任务从断点自动继续
  billing.onGrant = (accountId) => {
    const jobs = db.all("SELECT id, project_id FROM jobs WHERE account_id=? AND status='waiting' AND wait_reason='credits'", accountId);
    for (const jb of jobs) { queue.resume(jb.id); if (jb.project_id) { try { services.patchSettings(jb.project_id, { needCredits: false }); } catch (_) {} } }
    // N1：之前因为余额不足没认成的场景 / 产品，充值后自动补认一次（让「充值后会自动认」这句话成真）
    try {
      for (const as of db.all("SELECT id, kind, meta FROM assets WHERE account_id=? AND deleted_at IS NULL", accountId)) {
        const m = j(as.meta, {});
        if (m.recognizeError !== 'INSUFFICIENT_CREDITS' || m.desc) continue;
        if (as.kind === 'scene') {
          db.run("UPDATE assets SET meta=? WHERE id=?", JSON.stringify({ ...m, recognizing: true, recognizeError: null }), as.id);
          services.flow.recognize(as.id, 'scene');
        } else if (as.kind === 'product') {
          const prod = db.get('SELECT id FROM products WHERE account_id=? AND deleted_at IS NULL AND asset_ids LIKE ?', accountId, `%${as.id}%`);
          if (!prod) continue;
          db.run("UPDATE assets SET meta=? WHERE id=?", JSON.stringify({ ...m, recognizing: true, recognizeError: null }), as.id);
          services.flow.recognize(as.id, 'product');
        }
      }
    } catch (_) {}
  };
  // H5：合成被取消或最终失败后，别把作品卡在「合成中」——回滚进入前的状态（/bgm 触发的回 done）
  queue.on('changed', (job) => {
    try {
      if (!job || job.type !== 'finalize' || job.parent_id) return;
      if (!['failed', 'cancelled'].includes(job.status)) return;
      const p = db.get('SELECT id, account_id, state, settings FROM projects WHERE id=?', job.project_id);
      if (!p || p.state !== 'finalizing') return;
      const back = job.payload?.backTo === 'done' ? 'done' : 'making';
      db.run('UPDATE projects SET state=?, updated_at=? WHERE id=?', back, Date.now(), p.id);
      services.notify(p.account_id, { projectId: p.id, kind: 'action', title: '合成没完成，可以再点一次', body: back === 'done' ? '这条还在，之前的成片可以继续用；想重合成再点一次就好。' : '已经做好的段都保留着，回到制作页再点「合成成片」就行。' });
      services.emit?.(p.account_id, { type: 'project', projectId: p.id, fields: ['state'] });
    } catch (_) {}
  });
  const worker = new Worker(queue, handlers, { log: { error: (...a) => app.log.error(a.map(String).join(' ')) } });

  const app = Fastify({ logger, bodyLimit: 20 * 1024 * 1024, trustProxy: true });
  app.decorate('ctx', { cfg, db, queue, billing, auth, bridge, providers, services, worker });
  await app.register(multipart, { limits: { fileSize: 600 * 1024 * 1024, files: 12 } });

  app.setErrorHandler((err, req, reply) => {
    const code = err.code || (err.validation ? 'BAD_INPUT' : 'INTERNAL');
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : code === 'BAD_INPUT' ? 400 : code === 'UNAUTHORIZED' ? 401 : code === 'FORBIDDEN' ? 403 : code === 'NOT_FOUND' ? 404 : code === 'INSUFFICIENT_CREDITS' ? 402 : err instanceof AppError ? 400 : 500;
    if (status >= 500) req.log.error(err);
    reply.status(status).send({ error: { code, message: status >= 500 && !(err instanceof AppError) ? '服务器开小差了，请稍后重试' : customerError(code, err.message) || ERROR_TEXT[code] || '请求失败' } }); // 上游报错（厂商名 / 状态码）不原样给客户
  });

  registerRoutes(app);

  const webDist = resolve(ROOT, 'web', 'dist');
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/', wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url.startsWith('/api/') || req.raw.url.startsWith('/files/')) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async () => ({ ok: true, message: '前端尚未构建：请运行 npm run build（或 npm run dev 使用 Vite 开发服务器）' }));
  }

  if (startWorker && cfg.role !== 'api') {
    worker.start();
    // 作品保存期限：启动时扫一次，之后每小时一次
    const { sweepRetention } = await import('./pipeline/storage-life.js');
    const sweep = () => { try { sweepRetention(services); } catch (e) { app.log.error?.(e); } };
    sweep();
    const timer = setInterval(sweep, 3600e3); timer.unref?.();
    app.addHook('onClose', async () => clearInterval(timer));
  }
  app.addHook('onClose', async () => { await worker.stop(); services.stop?.(); db.close(); });
  return app;
}
