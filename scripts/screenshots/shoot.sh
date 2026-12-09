#!/bin/zsh
# 生成 README 截图：scripts/screenshots/shoot.sh [场景...]
# 先在项目根目录另开终端运行 `npx vite --port 5199`。截图输出到 assets/screenshots/<场景>-<语言>.png
set -euo pipefail
cd "${0:A:h}/../.."
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
OUT=assets/screenshots
mkdir -p "$OUT"
SCENES=("$@")
(( $#SCENES )) || SCENES=(main onepassword ai claude)
for scene in $SCENES; do
  for lang in zh-Hans en; do
    short=${lang/zh-Hans/zh}
    page=index.html
    [[ $scene == claude ]] && page=claude.html
    "$CHROME" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=2 --window-size=1360,860 \
      --default-background-color=00000000 --virtual-time-budget=8000 \
      --screenshot="$OUT/$scene-$short.png" "http://localhost:5199/scripts/screenshots/$page?scene=$scene&lang=$lang" 2>/dev/null >/dev/null
    echo "$OUT/$scene-$short.png"
  done
done
