#!/bin/bash
# 安裝 BigMagnifier 放大鏡（GNOME 擴充功能）
set -e
UUID="bigmagnifier@jesselin0420.github.io"
SRC="$(cd "$(dirname "$0")" && pwd)/$UUID"
DEST="$HOME/.local/share/gnome-shell/extensions/$UUID"

mkdir -p "$DEST/schemas"
cp "$SRC/metadata.json" "$SRC/extension.js" "$SRC/prefs.js" "$DEST/"
cp "$SRC/schemas/"*.gschema.xml "$DEST/schemas/"
glib-compile-schemas "$DEST/schemas/"

# 加到「已啟用的擴充功能」清單
gsettings set org.gnome.shell disable-user-extensions false
current="$(gsettings get org.gnome.shell enabled-extensions)"
if [[ "$current" != *"$UUID"* ]]; then
    if [[ "$current" == "@as []" || "$current" == "[]" ]]; then
        new="['$UUID']"
    else
        new="${current%]}, '$UUID']"
    fi
    gsettings set org.gnome.shell enabled-extensions "$new"
fi

echo
echo "安裝完成！"
echo "請「登出再登入」一次，之後按住滑鼠右鍵不放就會出現放大鏡。"
