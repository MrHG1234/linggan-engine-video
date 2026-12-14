#!/usr/bin/env bash
# 打 Windows 安装包（NSIS，x64）。可在 Mac 上交叉打包（未签名）。用法：bash scripts/package-win.sh
# 需要 Windows 版 ffmpeg：首次会通过 ffmpeg-static 的安装脚本下载 win32 二进制到项目内 client/release-res/bin（需联网）。
source "$(dirname "$0")/package-common.sh"
echo "→ 准备 Windows 版 ffmpeg / ffprobe"
TMP="$ROOT/client/release-res/.ffwin"; rm -rf "$TMP"; mkdir -p "$TMP"
( cd "$TMP" && npm_config_platform=win32 npm_config_arch=x64 npm install --no-save --no-package-lock ffmpeg-static@5 >/dev/null )
cp "$TMP/node_modules/ffmpeg-static/ffmpeg.exe" "$RES/bin/ffmpeg.exe"
cp node_modules/ffprobe-static/bin/win32/x64/ffprobe.exe "$RES/bin/ffprobe.exe"
rm -rf "$TMP"
touch "$RES/chromium/.keep"
cp -R "$RES" "$STAGE/release-res"
cd "$STAGE" && "$ROOT/node_modules/.bin/electron-builder" --config electron-builder.yml --win
echo "✅ 产物在 client/release/"
