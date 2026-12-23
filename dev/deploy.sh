#!/usr/bin/env bash
# Development: push the current src/ into the hot-reload loader without logging out.
# First time: ./dev/deploy.sh --install, then log out and back in once.
set -euo pipefail
cd "$(dirname "$0")/.."
D="${NET_WIDGET_DEV_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/gnome-shell/extensions/hot-reload@net-widget}"
if [ "${1:-}" = "--install" ]; then
  mkdir -p "$D" && cp dev/hot-reload@net-widget/{extension.js,metadata.json} "$D"/
  gnome-extensions disable net-widget@mgmehdiforme.github.io 2>/dev/null || true
  cur="$(gsettings get org.gnome.shell enabled-extensions)"
  case "$cur" in *hot-reload@net-widget*) ;; "@as []") gsettings set org.gnome.shell enabled-extensions "['hot-reload@net-widget']" ;;
    *) gsettings set org.gnome.shell enabled-extensions "${cur%]}, 'hot-reload@net-widget']" ;; esac
  echo "Loader installed. Log out and back in once, then run ./dev/deploy.sh after each change."; exit 0
fi
[ -d "$D" ] || { echo "Run ./dev/deploy.sh --install first."; exit 1; }
shopt -s nullglob
last=0
for f in "$D"/widget-*.js; do k="${f##*/widget-}"; k="${k%.js}"; [ "$k" -gt "$last" ] && last="$k"; done
n=$(( last + 1 ))
# The shell caches ES modules by URL, so its modules get a fresh name each time.
SHELL_MODS="lib modem net restart-dialog"
for m in $SHELL_MODS; do cp "src/$m.js" "$D/$m-$n.js"; done
{ sed -E "s#from './(lib|modem|net|restart-dialog)\.js'#from './\1-$n.js'#" src/widget.js; printf '\nexport function createWidget() { return new NetWidget(); }\n'; } > "$D/widget-$n.js.tmp"
# The Advisor and the monitor run as their own processes: fixed names.
for f in lib net radio store report advisor; do cp "src/$f.js" "$D/$f.js"; done
cp src/monitor.py "$D/monitor.py"
systemctl --user try-restart net-widget-monitor.service 2>/dev/null || true
mv "$D/widget-$n.js.tmp" "$D/widget-$n.js"
sleep 2   # let the loader import the new files before the old ones go
for f in "$D"/{widget,lib,modem,net,restart-dialog}-[0-9]*.js; do case "$f" in *-"$n".js) ;; *) rm -f "$f" ;; esac; done
echo "Loaded widget-$n.js (watch errors: journalctl --user -f -o cat | grep -i -E 'hot-reload|net-widget')"
