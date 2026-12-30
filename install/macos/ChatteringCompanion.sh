#!/bin/sh
# Fallback POSIX launcher for Chattering Companion.app (design/135).
# Used only if clang is unavailable during macOS staging; production macOS
# releases compile install/macos/ChatteringCompanion.m for native Apple Event
# (chattering-companion://) URL handling.
set -eu
RES="$(cd "$(dirname "$0")/../Resources" && pwd -P)"
APP="$RES/app"
NODE="$APP/runtime/node/bin/node"
SCRIPT="$APP/companion/desktop-companion.js"
LOG_DIR="$HOME/Library/Logs"
LOG="$LOG_DIR/Chattering Companion.log"
mkdir -p "$LOG_DIR"

alert() {
  /usr/bin/osascript -e 'on run argv' -e 'display alert "Chattering Companion could not start" message (item 1 of argv) as critical' -e 'end run' "$1" >/dev/null 2>&1 || true
}

if [ ! -x "$NODE" ] || [ ! -f "$SCRIPT" ]; then
  alert "The bundled runtime is missing. Reinstall Chattering Companion."
  exit 1
fi

printf '\n--- %s: Chattering Companion opened\n' "$(date '+%Y-%m-%d %H:%M:%S')" >>"$LOG"
DEFAULTS_ARG=""
if [ -f "$APP/companion-defaults.json" ]; then
  DEFAULTS_ARG="--defaults=$APP/companion-defaults.json"
fi

if [ -n "$DEFAULTS_ARG" ]; then
  nohup "$NODE" "$SCRIPT" --open "$DEFAULTS_ARG" "$@" >>"$LOG" 2>&1 </dev/null &
else
  nohup "$NODE" "$SCRIPT" --open "$@" >>"$LOG" 2>&1 </dev/null &
fi
PID=$!
sleep 1
if ! kill -0 "$PID" 2>/dev/null; then
  wait "$PID" || {
    alert "$(tail -n 4 "$LOG")

Details: ~/Library/Logs/Chattering Companion.log"
    exit 1
  }
fi
