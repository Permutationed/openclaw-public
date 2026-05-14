#!/bin/bash
# Stop both LinkedIn pollers started by start-pollers.sh.
#
# BUG-A1-19: never trust the PID file blindly. If the poller exited without
# removing the file and the OS recycled the PID, this would kill an unrelated
# user process. Verify the live process command matches the expected poller
# script before sending kill (poller_cmd_matches handles that).
# shellcheck source=lib/poller-pid.sh
source "$(dirname "$0")/lib/poller-pid.sh"

script_for() {
  case "$1" in
    acceptance) echo "poll-acceptance.ts" ;;
    replies) echo "poll-replies.ts" ;;
    *) return 1 ;;
  esac
}

for name in acceptance replies; do
  pidfile="$(poller_pidfile "$name")"
  script="$(script_for "$name")"
  if [ -f "$pidfile" ]; then
    pid="$(cat "$pidfile" 2>/dev/null || true)"
    if [ -z "$pid" ]; then
      echo "[$name] empty pidfile; removing"
      rm -f "$pidfile"
      continue
    fi
    if ! [[ "$pid" =~ ^[0-9]+$ ]]; then
      echo "[$name] pidfile contains non-numeric value: $pid; removing"
      rm -f "$pidfile"
      continue
    fi
    if poller_is_alive "$pid"; then
      if poller_cmd_matches "$pid" "$script"; then
        if kill "$pid" 2>/dev/null; then
          echo "[$name] stopped (pid=$pid)"
        else
          echo "[$name] kill failed (pid=$pid)"
        fi
      else
        echo "[$name] pid=$pid is not our poller (cmd mismatch); refusing to kill"
      fi
    else
      echo "[$name] not running (stale pidfile)"
    fi
    rm -f "$pidfile"
  else
    echo "[$name] no pidfile"
  fi
done
