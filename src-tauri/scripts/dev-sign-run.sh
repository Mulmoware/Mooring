#!/bin/sh
# cargo runner（见 .cargo/config.toml）：只给应用本体 mooring 签名，测试二进制不动。
# 没有这张证书的机器直接按未签名运行。正式打包的签名由 tauri.conf.json 的 bundle.macOS 负责。
BIN="$1"
ID="${MOORING_SIGN_IDENTITY:-Developer ID Application: MULMOWARE PTE. LTD. (YPHK6N6VP7)}"
if [ "$(basename "$BIN")" = "mooring" ] && security find-identity -v -p codesigning 2>/dev/null | grep -qF "$ID"; then
  # 开发版不需要时间戳（省一次联网）和 hardened runtime
  codesign --force --timestamp=none --sign "$ID" --identifier com.mulmoware.mooring "$BIN" 2>/dev/null \
    || echo "[dev-sign] 签名失败，按未签名运行" >&2
fi
exec "$@"
