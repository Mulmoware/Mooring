#!/bin/zsh
# 打包 macOS 正式版：编译 → 签名 → 公证 → 钉票 → 验证，产出可以直接发给别人的 .dmg。
#
# 用法：scripts/release-mac.sh [arm|universal|intel] [更新说明.json]
#       arm（默认）Apple 芯片版；universal 通用包（Apple 芯片 + Intel）
#       更新说明显示在「设置 → 关于」里，按界面语言取，kind 是 new / improved / fixed / security：
#         {"zh-Hans": [["new", "支持 MongoDB"], …], "zh-Hant": […], "en": […]}
#
# 产出（在 src-tauri/target/<target>/release/bundle/ 下）：
#   dmg/Mooring_<版本>_<架构>.dmg          给新用户下载
#   Mooring_<版本>_<架构>.app.tar.gz(.sig)  自动更新用的包和签名
#   latest.json                            自动更新的版本清单
# 这几个文件都要传到 GitHub Release v<版本>，稳定版从 releases/latest/download/latest.json 检查更新。
# 测试版通道读仓库里的 updates/beta.json：脚本会把 latest.json 复制过去，提交后测试版用户也能收到。
# 发测试版时把 Release 标成 prerelease（稳定版用户就看不到），只提交 updates/beta.json。
#
# 一次性准备：
#   1. 钥匙串里有 Developer ID Application 证书（身份名写在 src-tauri/tauri.conf.json 的 bundle.macOS.signingIdentity）
#   2. Apple ID 的「App 专用密码」存进钥匙串，项目里不保存任何账号密码：
#        security add-generic-password -s mooring-notary -a <Apple ID> -w
#   3. 自动更新的签名私钥和它的口令在钥匙串的 mooring-updater、mooring-updater-password 里，
#      公钥在 tauri.conf.json 的 plugins.updater.pubkey。私钥丢了，已安装的应用就收不到更新了，要另外备份
set -euo pipefail
cd "${0:A:h}/.."
# rustup 装的 cargo 不一定在 PATH 里（比如从非登录 shell 运行）
command -v cargo >/dev/null || export PATH="$HOME/.cargo/bin:$PATH"

case "${1:-arm}" in
  arm) TARGET=aarch64-apple-darwin ARCH=aarch64 PLATFORMS=(darwin-aarch64) ;;
  universal) TARGET=universal-apple-darwin ARCH=universal PLATFORMS=(darwin-aarch64 darwin-x86_64) ;;
  intel) TARGET=x86_64-apple-darwin ARCH=x64 PLATFORMS=(darwin-x86_64) ;;
  *) echo "用法：$0 [arm|universal|intel] [更新说明.json]" >&2; exit 2 ;;
esac
NOTES=${2:-}
[[ -z "$NOTES" || -f "$NOTES" ]] || { echo "找不到更新说明：$NOTES" >&2; exit 1; }
VERSION=$(python3 -c 'import json; print(json.load(open("src-tauri/tauri.conf.json"))["version"])')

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

# 更新包的签名私钥（Tauri 打包时用它给 .app.tar.gz 签名）
TAURI_SIGNING_PRIVATE_KEY=$(security find-generic-password -s mooring-updater -w 2>/dev/null) || {
  echo "钥匙串里没有 mooring-updater（自动更新的签名私钥）" >&2; exit 1; }
TAURI_SIGNING_PRIVATE_KEY_PASSWORD=$(security find-generic-password -s mooring-updater-password -w 2>/dev/null) || {
  echo "钥匙串里没有 mooring-updater-password" >&2; exit 1; }
export TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD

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

# 自动更新：.app.tar.gz 里是已经公证、钉票的 .app
echo "==> 自动更新包"
TGZ=$(print -l "$BUNDLE"/macos/*.app.tar.gz(N) | head -1)
[[ -n "$TGZ" && -f "$TGZ.sig" ]] || { echo "没找到更新包或签名：$BUNDLE/macos" >&2; exit 1; }
CHECK=$(mktemp -d)
tar -xzf "$TGZ" -C "$CHECK"
xcrun stapler validate "$CHECK"/*.app
spctl -a -vv -t exec "$CHECK"/*.app
rm -rf "$CHECK"
UPD="$BUNDLE/Mooring_${VERSION}_${ARCH}.app.tar.gz"
cp "$TGZ" "$UPD"
cp "$TGZ.sig" "$UPD.sig"
python3 - "$VERSION" "$UPD" "$NOTES" "${PLATFORMS[@]}" > "$BUNDLE/latest.json" <<'PY'
import json, sys, datetime, os
version, upd, notes, *platforms = sys.argv[1:]
url = f"https://github.com/Mulmoware/Mooring/releases/download/v{version}/{os.path.basename(upd)}"
sig = open(upd + ".sig").read().strip()
# 校验格式后原样作为字符串放进 notes，应用里再解析
body = json.dumps(json.load(open(notes)), ensure_ascii=False) if notes else ""
print(json.dumps({
    "version": version,
    "notes": body,
    "pub_date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "platforms": {p: {"signature": sig, "url": url} for p in platforms},
    "mooring": {"size": os.path.getsize(upd)},
}, ensure_ascii=False, indent=2))
PY
mkdir -p updates
cp "$BUNDLE/latest.json" updates/beta.json

echo "==> 完成"
echo "    $DMG"
echo "    $UPD(.sig)"
echo "    $BUNDLE/latest.json"
