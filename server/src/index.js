// 服务端启动入口
import { createApp } from './app.js';

const app = await createApp({}, { logger: { level: process.env.LOG_LEVEL || 'info', transport: undefined } });
const { cfg, services } = app.ctx;
await app.listen({ port: cfg.port, host: cfg.host });
services.listenPort = app.server.address().port;
app.log.info(`灵感引擎·短视频版 已启动：${cfg.publicUrl}（模式：${cfg.providerMode}${cfg.embeddedMockClient ? '，内嵌模拟客户端' : ''}）`);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { app.log.info('正在停止（进行中的任务会在下次启动时从检查点续跑）…'); await app.close(); process.exit(0); });
