#!/bin/bash
# 移除 BigMagnifier 放大鏡
UUID="bigmagnifier@jesselin0420.github.io"
gnome-extensions disable "$UUID" 2>/dev/null || true
rm -rf "$HOME/.local/share/gnome-shell/extensions/$UUID"
echo "已移除。登出再登入後就完全消失。"
