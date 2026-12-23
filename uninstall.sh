#!/usr/bin/env bash
set -euo pipefail
UUID="net-widget@mgmehdiforme.github.io"
gnome-extensions disable "$UUID" 2>/dev/null || true
systemctl --user disable --now net-widget-monitor.service 2>/dev/null || true
rm -f "${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/net-widget-monitor.service"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
for d in "$UUID" hot-reload@net-widget; do
  if [ -f "$DATA/gnome-shell/extensions/$d/report.js" ] && command -v gjs >/dev/null; then
    gjs -m "$DATA/gnome-shell/extensions/$d/report.js" --forget || true
    break
  fi
done
rm -rf "$DATA/gnome-shell/extensions/$UUID"
if [ -d "$DATA/gnome-shell/extensions/hot-reload@net-widget" ]; then
  gnome-extensions disable hot-reload@net-widget 2>/dev/null || true
  rm -rf "$DATA/gnome-shell/extensions/hot-reload@net-widget"
fi
echo "Removed. Your saved layout, usage and recorded radio data stay in $DATA/gnome-net-widget (delete it to reset)."
