#!/bin/zsh
# 打包 macOS 正式版：编译 → 签名 → 公证 → 钉票 → 验证，产出可以直接发给别人的 .dmg。
#
# 用法：scripts/release-mac.sh             Apple 芯片版（默认）
#       scripts/release-mac.sh universal   通用包（Apple 芯片 + Intel）
#
# 一次性准备：
#   1. 钥匙串里有 Developer ID Application 证书（身份名写在 src-tauri/tauri.conf.json 的 bundle.macOS.signingIdentity）
#   2. Apple ID 的「App 专用密码」存进钥匙串，项目里不保存任何账号密码：
#        security add-generic-password -s mooring-notary -a <Apple ID> -w
set -euo pipefail
cd "${0:A:h}/.."
# rustup 装的 cargo 不一定在 PATH 里（比如从非登录 shell 运行）
command -v cargo >/dev/null || export PATH="$HOME/.cargo/bin:$PATH"

case "${1:-arm}" in
  arm) TARGET=aarch64-apple-darwin ;;
  universal) TARGET=universal-apple-darwin ;;
  intel) TARGET=x86_64-apple-darwin ;;
  *) echo "用法：$0 [arm|universal|intel]" >&2; exit 2 ;;
esac

ITEM=mooring-notary
IDENTITY=$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["bundle"]["macOS"]["signingIdentity"])')
TEAM=${${IDENTITY##*\(}%\)}
if ! security find-identity -v -p codesigning | grep -qF "$IDENTITY"; then
  echo "钥匙串里找不到可用的签名身份：$IDENTITY" >&2; exit 1
fi
ACCOUNT=$(security find-generic-password -s "$ITEM" 2>/dev/null | sed -n 's/.*"acct"<blob>="\(.*\)"/\1/p') || true
if [[ -z "$ACCOUNT" ]]; then
  echo "钥匙串里没有 $ITEM，先执行：security add-generic-password -s $ITEM -a <Apple ID> -w" >&2; exit 1
fi

# Tauri 打包时用这三个变量给 .app 签名后公证并钉票
export APPLE_ID="$ACCOUNT" APPLE_TEAM_ID="$TEAM"
APPLE_PASSWORD=$(security find-generic-password -s "$ITEM" -w)
export APPLE_PASSWORD

echo "==> 编译并签名、公证 .app（$TARGET）"
mise exec -- pnpm tauri build --target "$TARGET"

BUNDLE="src-tauri/target/$TARGET/release/bundle"
APP=$(print -l "$BUNDLE"/macos/*.app(N) | head -1)
DMG=$(print -l "$BUNDLE"/dmg/*.dmg(Nom) | head -1)
[[ -n "$APP" && -n "$DMG" ]] || { echo "没找到打包产物：$BUNDLE" >&2; exit 1; }

# dmg 是用户下载的最外层文件，也单独签名、公证并钉票
echo "==> 公证 dmg"
codesign -v "$DMG" 2>/dev/null || codesign --sign "$IDENTITY" --timestamp "$DMG"
xcrun notarytool submit "$DMG" --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_PASSWORD" --wait
xcrun stapler staple "$DMG"

echo "==> 验证（Gatekeeper 视角）"
spctl -a -vv -t exec "$APP"
spctl -a -vv -t open --context context:primary-signature "$DMG"
xcrun stapler validate "$DMG"

echo "==> 完成：$DMG"
