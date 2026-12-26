#!/usr/bin/env bash
# 在苹果电脑（macOS）上一条命令完成：准备 Node.js → 安装依赖 → 构建 → 安装到“应用程序”并启动。
# 用法：bash scripts/install-mac.sh
set -euo pipefail

log()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m提示：%s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31m安装失败：%s\033[0m\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_CACHE="$HOME/.cache/cloudsync-node"

[ "$(uname -s)" = "Darwin" ] || fail "此脚本需要在苹果电脑（macOS）的终端里运行。"
[ -f "$PROJECT_DIR/package.json" ] && [ -f "$PROJECT_DIR/electron-builder.yml" ] || fail "项目目录不完整：$PROJECT_DIR"

ARCH="$(uname -m)"
case "$ARCH" in
  arm64)  NODE_ARCH="arm64"; EB_ARCH="arm64"; APP_DIR_NAME="mac-arm64" ;;
  x86_64) NODE_ARCH="x64";   EB_ARCH="x64";   APP_DIR_NAME="mac" ;;
  *) fail "暂不支持该 CPU 架构：$ARCH" ;;
esac

log "项目目录：$PROJECT_DIR（架构：$ARCH）"

# 1. Node.js 22+：优先使用系统已有的；没有则下载便携版到用户缓存，不需要管理员密码、不改系统目录。
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  local major
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [ "$major" -ge 22 ] 2>/dev/null
}

if ! node_ok; then
  for cached in "$NODE_CACHE"/node-v22.*-darwin-"$NODE_ARCH"/bin; do
    if [ -x "$cached/node" ] && [ -x "$cached/npm" ]; then export PATH="$cached:$PATH"; break; fi
  done
fi
if ! node_ok; then
  log "未检测到 Node.js 22+，下载便携版 Node.js 22（仅当前用户，无需管理员密码）"
  mkdir -p "$NODE_CACHE"
  TMP_NODE="$(mktemp -d "${TMPDIR:-/tmp}/cloudsync-node.XXXXXX")"
  BASE_URL="https://nodejs.org/dist/latest-v22.x"
  curl -fsSL "$BASE_URL/SHASUMS256.txt" -o "$TMP_NODE/SHASUMS256.txt" || fail "无法下载 Node.js 校验清单，请检查网络连接后重试。"
  LINE="$(grep -E "node-v22\.[0-9]+\.[0-9]+-darwin-${NODE_ARCH}\.tar\.gz\$" "$TMP_NODE/SHASUMS256.txt" | head -1 || true)"
  [ -n "$LINE" ] || fail "未找到适用于 darwin-${NODE_ARCH} 的 Node.js 22 安装包。"
  NODE_SHA="$(echo "$LINE" | awk '{print $1}')"
  NODE_FILE="$(echo "$LINE" | awk '{print $2}')"
  log "下载 $NODE_FILE"
  curl -fL "$BASE_URL/$NODE_FILE" -o "$TMP_NODE/$NODE_FILE" || fail "Node.js 下载失败，请检查网络后重试。"
  ACTUAL_SHA="$(shasum -a 256 "$TMP_NODE/$NODE_FILE" | awk '{print $1}')"
  [ "$ACTUAL_SHA" = "$NODE_SHA" ] || fail "Node.js 安装包 SHA-256 校验失败，已中止。"
  tar -xzf "$TMP_NODE/$NODE_FILE" -C "$NODE_CACHE" || fail "Node.js 解压失败。"
  NODE_DIR="$NODE_CACHE/${NODE_FILE%.tar.gz}"
  # The system manages this unique temporary directory.
  export PATH="$NODE_DIR/bin:$PATH"
  node_ok || fail "便携版 Node.js 准备后仍不可用。"
  warn "已使用便携版 Node.js $(node -v)（位于 $NODE_DIR），未修改系统目录。"
fi
log "Node.js $(node -v) / npm $(npm -v)"

# 2. Build in a fresh temporary directory without touching previous builds.
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/CloudSyncBuild.XXXXXXXX")"
log "本次独立构建目录：$BUILD_DIR"
rsync -a \
  --exclude 'node_modules' \
  --exclude 'release' \
  --exclude 'dist' \
  --exclude '.tmp' \
  --exclude '.git' \
  --exclude 'vendor/engine/win' \
  "$PROJECT_DIR/" "$BUILD_DIR/" || fail "复制项目到本地构建目录失败。"
cd "$BUILD_DIR"

# 3. 安装依赖
log "安装项目依赖（首次需要几分钟，请保持网络连接）"
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund || fail "npm ci 失败，请检查网络连接后重试。"
else
  npm install --no-audit --no-fund || fail "npm install 失败，请检查网络连接后重试。"
fi

# 4. 校验/准备随包分发的 macOS 同步引擎
log "检查随包分发的 Syncthing 引擎（macOS universal）"
ENGINE="vendor/engine/mac/syncthing"
if [ ! -s "$ENGINE" ]; then npm run engine:fetch -- --platform mac --force || fail "准备 macOS 同步引擎失败。"; fi
ENGINE_SHA="$(shasum -a 256 "$ENGINE" | awk '{print $1}')"
[ "$ENGINE_SHA" = '854bb11ccc44b3d3f105a06d3d3a37b63617dc410cfafa88a9a24033d2349cfa' ] || fail "同步引擎校验失败，未替换旧版。"
chmod 755 "$ENGINE"

# 5. 构建并打包为 .app（ad-hoc 签名，当前 Mac 架构）
log "构建应用并打包 macOS .app（$EB_ARCH）"
npm run build || fail "应用代码构建失败。"
npx electron-builder --mac "--${EB_ARCH}" --dir --publish never || fail "生成 macOS 应用失败。"

APP_SRC="$BUILD_DIR/release/$APP_DIR_NAME/私有同步.app"
[ -d "$APP_SRC" ] || fail "未找到构建出的 私有同步.app（预期位置：$APP_SRC）。"
[ -x "$APP_SRC/Contents/MacOS/私有同步" ] || fail "应用可执行文件缺失，打包结果不完整。"
[ -x "$APP_SRC/Contents/Resources/engine/mac/syncthing" ] || fail "应用内缺少 macOS 同步引擎，打包结果不完整。"

# 6. Stage and verify first; do not change the old app or profile during build.
if [ -d '/Applications/私有同步.app' ] && [ -d "$HOME/Applications/私有同步.app" ]; then
  fail '发现两个安装位置。请先确认使用的是哪一个，本次不替换。'
fi
if [ -d '/Applications/私有同步.app' ]; then TARGET_DIR='/Applications'
elif [ -d "$HOME/Applications/私有同步.app" ] || [ ! -w '/Applications' ]; then
  TARGET_DIR="$HOME/Applications"; mkdir -p "$TARGET_DIR"
else TARGET_DIR='/Applications'; fi
TARGET_APP="$TARGET_DIR/私有同步.app"
[ -w "$TARGET_DIR" ] || fail "当前用户无法更新 $TARGET_DIR，未改变旧版。"
[ ! -L "$TARGET_APP" ] || fail '安装位置是符号链接，已停止。'
if [ -e "$TARGET_APP" ]; then
  OLD_ID="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$TARGET_APP/Contents/Info.plist")"
  [ "$OLD_ID" = 'com.cloudsync.desktop' ] || fail '应用标识不匹配，未替换。'
  OLD_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$TARGET_APP/Contents/Info.plist")"
  node -e 'const parse = s => s.split(".").map(Number); const [a,b]=process.argv.slice(1).map(parse); for(let i=0;i<3;i++){if(a[i]>b[i]) process.exit(1); if(a[i]<b[i]) break;}' "$OLD_VERSION" "$(node -p 'require("./package.json").version')" || fail '已安装更新的版本，拒绝降级。'
fi
STAGE="$(mktemp -d "$TARGET_DIR/.CloudSyncUpdate.XXXXXXXX")"
NEW_APP="$STAGE/私有同步.app"
ditto "$APP_SRC" "$NEW_APP"
if ! codesign --verify --deep --strict "$NEW_APP" >/dev/null 2>&1; then
  warn '打包产物的签名校验未通过，正在暂存副本上重新进行本机 ad-hoc 签名…'
  codesign --force --deep --sign - "$NEW_APP" || fail '本机 ad-hoc 签名失败，原安装不变。'
  codesign --verify --deep --strict "$NEW_APP" || fail '签名校验未通过，原安装不变。'
fi
[ -x "$NEW_APP/Contents/Resources/engine/mac/syncthing" ] || fail '引擎不可执行，原安装不变。'
if pgrep -f '/私有同步[.]app/Contents/(MacOS/私有同步|Resources/engine/mac/syncthing)( |$)' >/dev/null; then
  fail '请在菜单栏选择「完全退出私有同步」，再重新运行更新命令。'
fi
BACKUP_APP="$STAGE/previous.app.backup"
if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP" || fail '无法保留旧版，已停止更新。'
  log "原版应用保留在 $BACKUP_APP"
fi
if ! mv "$NEW_APP" "$TARGET_APP"; then
  if [ -d "$BACKUP_APP" ] && [ ! -e "$TARGET_APP" ]; then mv "$BACKUP_APP" "$TARGET_APP"; fi
  fail "更新未完成，请检查 $STAGE。"
fi
log "已安装：$TARGET_APP。未清理原有用户数据。"
open "$TARGET_APP" || fail '安装完成，但未能启动。请记录 macOS 提示。'
log '已请求启动。打开「配对设备」检查本机 Tailscale 地址与配对码。'
