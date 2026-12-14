#!/usr/bin/env node
// 本地开发：同时启动服务端（mock 模式，内嵌模拟客户端）和前端 Vite 开发服务器。
// 用法：npm run dev   → 打开 http://127.0.0.1:5173
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('..', import.meta.url));
const env = { ...process.env, PROVIDER_MODE: process.env.PROVIDER_MODE || 'mock' };
const procs = [
  spawn(process.execPath, ['server/src/index.js'], { cwd: root, env, stdio: 'inherit' }),
  spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['vite'], { cwd: `${root}/web`, env, stdio: 'inherit' }),
];
const stop = () => { for (const p of procs) p.kill(); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
for (const p of procs) p.on('exit', (c) => { if (c) { console.error('子进程退出', c); stop(); } });
