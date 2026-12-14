// 把 Electron 主进程（ESM 源码 + workspace 包）打成单个 CJS 文件，避免安装包里的 workspace 软链接问题。
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(here, 'dist'), { recursive: true });
await build({
  entryPoints: [join(here, 'src/main/main.js')],
  outfile: join(here, 'dist/main.cjs'),
  bundle: true, platform: 'node', format: 'cjs', target: 'node20',
  external: ['electron', 'playwright-core', 'ffmpeg-static', 'ffprobe-static', '@playwright-labs/ghost-cursor'],
  logLevel: 'warning',
});
copyFileSync(join(here, 'src/main/preload.cjs'), join(here, 'dist/preload.cjs'));
console.log('客户端主进程已构建 → client/dist/main.cjs');
