#!/bin/bash
# Start/stop WorkLite inside the desktop Aqua session (needed for screen capture over SSH).
# Usage: worklite-start.sh start|stop|restart|status|install-agent|stop-services
# `launchctl asuser` needs root, so from SSH the .app is opened through a per-user
# LaunchAgent (LimitLoadToSessionType=Aqua) that lives in gui/<uid>.
set -euo pipefail
APP="${WORKLITE_APP:-$HOME/Applications/WorkLite.app}"
ROOT="${WORKLITE_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
NODE="${NODE:-$HOME/.local/share/worklite-node-v24.15.0/bin/node}"
CURRENT="$ROOT/.data/deployment/runtime/current.json"
UID_NUM="$(id -u)"
LABEL=com.worklite.desktop.launch
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

install_agent() {
  mkdir -p "$(dirname "$PLIST")"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>$LABEL</string>
<key>ProgramArguments</key><array><string>/usr/bin/open</string><string>-a</string><string>$APP</string></array>
<key>RunAtLoad</key><true/>
<key>LimitLoadToSessionType</key><string>Aqua</string>
</dict></plist>
PL
}

start_app() {
  if [ -n "$(app_pids)" ]; then return 0; fi
  if [ "$(launchctl managername)" = Aqua ]; then open -a "$APP"
  elif [ "$UID_NUM" = 0 ]; then launchctl asuser "$UID_NUM" open -a "$APP"
  else
    [ -f "$PLIST" ] || install_agent
    if launchctl print "gui/$UID_NUM/$LABEL" >/dev/null 2>&1; then launchctl kickstart -k "gui/$UID_NUM/$LABEL"
    else launchctl bootstrap "gui/$UID_NUM" "$PLIST"; fi
  fi
}

app_pids() {
  ps -ax -o pid=,comm= | awk -v app="$APP/Contents/MacOS/worklite-launcher" '{
    pid = $1
    sub(/^[[:space:]]*[0-9]+[[:space:]]+/, "")
    if ($0 == app) print pid
  }'
}

stop_services() {
  [ -f "$CURRENT" ] || return 0
  "$NODE" - "$CURRENT" <<'JS'
const { readFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const current = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const targets = [[current.pid, 'managed-runtime.mjs'], [current.gateway?.pid, 'managed-gateway.mjs']];
for (const [pid, script] of targets) {
  if (!Number.isInteger(pid)) continue;
  try {
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
    if (command.includes(script)) process.kill(pid, 'SIGTERM');
  } catch { /* already stopped */ }
}
JS
}

case "${1:-status}" in
  start|restart)
    [ -x "$APP/Contents/MacOS/worklite-launcher" ] || { echo "missing $APP; run scripts/macos-launcher/build.sh" >&2; exit 1; }
    if [ "$1" = restart ]; then
      "$0" stop
      sleep 3
      for ((attempt = 0; attempt < 50; attempt++)); do
        [ -n "$(app_pids)" ] || break
        sleep 0.2
      done
      if [ -n "$(app_pids)" ]; then echo "WorkLite.app is still stopping" >&2; exit 1; fi
    fi
    start_app ;;
  install-agent) install_agent; echo "$PLIST" ;;
  stop)
    pids="$(app_pids)"; [ -n "$pids" ] && kill -TERM $pids || stop_services ;;
  stop-services) stop_services ;;
  status)
    echo "launcher pids: $(app_pids | tr '\n' ' ')"
    for port in 23390 23391 23392; do
      printf '%s: ' "$port"; lsof -nP -iTCP:$port -sTCP:LISTEN -t 2>/dev/null | head -1 | grep . || echo "not listening"
    done ;;
  *) echo "usage: $0 start|stop|restart|status|install-agent" >&2; exit 2 ;;
esac
