#!/usr/bin/env bash
# 打 macOS 安装包（dmg，arm64 + x64）。用法：
#   bash scripts/package-mac.sh            # 正式打包（dmg）
#   bash scripts/package-mac.sh --dir      # 只出 .app 目录（本机快速验证，不压 dmg）
#   WITH_CHROMIUM=0 bash scripts/package-mac.sh   # 不随包带内嵌 Chromium（默认带：补充说明 2 要求客户端内嵌 Chromium 后台找对标；包会大 ~150MB）
# 浏览器优先用商家本机的 Chrome（DECISIONS D27）；不签名（未配置证书时），仅供内测。
source "$(dirname "$0")/package-common.sh"
echo "→ 准备 ffmpeg / ffprobe（macOS）"
cp node_modules/ffmpeg-static/ffmpeg "$RES/bin/ffmpeg"
ARCH="$(uname -m)"; [ "$ARCH" = "x86_64" ] && ARCH=x64
cp "node_modules/ffprobe-static/bin/darwin/$ARCH/ffprobe" "$RES/bin/ffprobe"
chmod +x "$RES/bin/"*
if [ "${WITH_CHROMIUM:-1}" = "1" ]; then
  SRC="$(ls -d "$HOME/Library/Caches/ms-playwright"/chromium-* 2>/dev/null | sort -V | tail -1 || true)"
  if [ -n "$SRC" ]; then echo "→ 随包带 Chromium：$SRC"; cp -R "$SRC/"* "$RES/chromium/"; else echo "⚠ 本机没有 Playwright Chromium，跳过（安装包将只使用商家本机 Chrome）"; fi
fi
touch "$RES/chromium/.keep"
cp -R "$RES" "$STAGE/release-res"
cd "$STAGE"
if [ "${1:-}" = "--dir" ]; then "$ROOT/node_modules/.bin/electron-builder" --config electron-builder.yml --mac dir --"$(uname -m | sed 's/x86_64/x64/')" -c.electronDist="$ROOT/node_modules/electron/dist"  # 用本机已装的 Electron，不联网
else "$ROOT/node_modules/.bin/electron-builder" --config electron-builder.yml --mac; fi
echo "✅ 产物在 client/release/"
