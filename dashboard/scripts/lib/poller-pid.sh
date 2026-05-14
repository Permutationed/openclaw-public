#!/bin/bash
# Shared poller PID helpers. Source from start-pollers.sh / stop-pollers.sh.

POLLER_PID_DIR="${POLLER_PID_DIR:-$HOME/.openclaw/run}"

# Match a pid's command line against `bun scripts/<expected>` so a recycled
# pid never gets targeted as one of our pollers.
poller_cmd_matches() {
  local pid="$1"
  local script="$2"
  local cmdline
  cmdline="$(ps -o command= -p "$pid" 2>/dev/null || true)"
  if [ -z "$cmdline" ]; then return 1; fi
  case "$cmdline" in
    *bun*"scripts/${script}"*) return 0 ;;
    *) return 1 ;;
  esac
}

poller_is_alive() {
  local pid="$1"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

poller_pidfile() {
  echo "${POLLER_PID_DIR}/poller-$1.pid"
}
