#!/bin/bash
# Builds and ad-hoc signs ~/Applications/WorkLite.app (override with APP=...).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="${WORKLITE_ROOT:-$(cd "$here/../.." && pwd)}"  # use the main checkout (owns .data), not a worktree
node="${WORKLITE_NODE:-$HOME/.local/share/worklite-node-v24.15.0/bin/node}"
app="${APP:-$HOME/Applications/WorkLite.app}"
[ -x "$node" ] || { echo "node not found: $node" >&2; exit 1; }
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp "$here/../../src-tauri/icons/icon.icns" "$app/Contents/Resources/WorkLite.icns"
cp "$here/Info.plist" "$app/Contents/Info.plist"
clang -O2 -Wall -fobjc-arc -mmacosx-version-min=12.0 -framework Cocoa -framework WebKit -o "$app/Contents/MacOS/worklite-launcher" "$here/launcher.m" \
  -DWORKLITE_ROOT="\"$root\"" -DWORKLITE_NODE="\"$node\"" -DWORKLITE_NODE_DIR="\"$(dirname "$node")\""
codesign --force -s - --identifier com.worklite.desktop "$app"
codesign -dv "$app"
