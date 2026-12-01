#!/bin/bash
# 在平板上装离线软件（普通用户运行，不用 sudo）。可重复执行。
set -euo pipefail
SRC="$(cd "$(dirname "$0")" && pwd)"
DST="$HOME/nfc-offline"
mkdir -p "$DST" "$HOME/.local/share/applications"
if [ "$SRC" != "$DST" ]; then
  cp "$SRC"/{index.html,nfc-offline.py,nfc-offline.svg,pinyin-dict.NOTICE.txt,install.sh} "$DST/"
fi
chmod +x "$DST/nfc-offline.py"
ENTRY="$HOME/.local/share/applications/com.tiandi.NfcOffline.desktop"
cat > "$ENTRY" <<DESKTOP
[Desktop Entry]
Type=Application
Name=NFC 标签（离线）
Exec=$DST/nfc-offline.py
Icon=$DST/nfc-offline.svg
Terminal=false
Categories=Utility;
StartupNotify=true
StartupWMClass=com.tiandi.NfcOffline
DESKTOP
DESK="$(xdg-user-dir DESKTOP 2>/dev/null || echo "$HOME/Desktop")"
if [ -d "$DESK" ]; then
  install -m 0755 "$ENTRY" "$DESK/NFC标签（离线）.desktop"
  gio set "$DESK/NFC标签（离线）.desktop" metadata::trusted true 2>/dev/null || true
fi
echo "已安装到 $DST"
