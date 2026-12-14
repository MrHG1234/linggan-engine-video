# 打包公共步骤（被 package-mac.sh / package-win.sh 引用）。只在项目目录内读写，不签名、不上传、不发布。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export PATH="$HOME/.local/node/bin:$PATH"
cd "$ROOT"
# 下载缓存放在项目目录内（不写用户目录）
export ELECTRON_CACHE="$ROOT/client/.cache/electron" ELECTRON_BUILDER_CACHE="$ROOT/client/.cache/electron-builder"
command -v node >/dev/null || { echo "找不到 node：请先安装到 ~/.local/node（见 PROGRESS.md）"; exit 1; }
[ -d node_modules ] || npm install
RES="$ROOT/client/release-res"
rm -rf "$RES"; mkdir -p "$RES/bin" "$RES/chromium"
echo "→ 构建客户端主进程"
node client/build.mjs
# 默认服务器地址写进安装包（SERVER_URL=https://你的域名 bash scripts/package-mac.sh）
if [ -n "${SERVER_URL:-}" ]; then echo "{\"serverUrl\":\"$SERVER_URL\"}" > "$ROOT/client/dist/defaults.json"; fi
# 在独立的暂存目录里打包：electron-builder 在 npm workspaces 里装生产依赖会清理根 node_modules（连它自己都删掉），
# 所以把主进程产物 + 只含运行时外部依赖的 package.json 放到 client/.stage，单独装依赖后再打包。
STAGE="$ROOT/client/.stage"
rm -rf "$STAGE"; mkdir -p "$STAGE/build"
cp -R client/dist "$STAGE/dist"
cp client/build/offline.html "$STAGE/build/"
node -e '
const root = require("./package.json"), c = require("./client/package.json"), lock = require("./package-lock.json");
const ver = (n) => lock.packages["node_modules/" + n]?.version || c.dependencies?.[n] || "*";
const deps = Object.fromEntries(["playwright-core", "@playwright-labs/ghost-cursor"].map((n) => [n, ver(n)]));
const pkg = { name: "lingjing-video-client", productName: "灵感引擎·短视频版", version: root.version, description: c.description, author: c.author || "灵感引擎", main: "dist/main.cjs", private: true, dependencies: deps };
require("fs").writeFileSync("client/.stage/package.json", JSON.stringify(pkg, null, 1));'
( cd "$STAGE" && npm install --omit=dev --no-package-lock --no-audit --no-fund >/dev/null )
cp client/electron-builder.yml "$STAGE/"
sed -i.bak 's#^  output: release#  output: ../release#' "$STAGE/electron-builder.yml" && rm -f "$STAGE/electron-builder.yml.bak"
