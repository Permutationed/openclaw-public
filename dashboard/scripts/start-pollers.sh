#!/bin/bash
# Start both LinkedIn pollers in the background. Idempotent.
set -e
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR/.."
# shellcheck source=lib/poller-pid.sh
source "$SCRIPT_DIR/lib/poller-pid.sh"

mkdir -p "$POLLER_PID_DIR"

start_poller() {
  local name="$1"
  local script="$2"
  shift 2
  local pidfile
  pidfile="$(poller_pidfile "$name")"
  # M17 fix: atomic pidfile claim. The previous flow checked existence,
  # spawned, then wrote the pid — a second invocation racing inside that
  # window would also pass the check and spawn a duplicate poller. Use
  # `set -o noclobber` + `>` as the atomic primitive (same idiom as
  # `mkdir`-based locks; portable across mac/linux without requiring
  # `flock`, which BSD `bash` lacks). The placeholder pid `$$` is replaced
  # with the real child pid once spawn returns.
  # M17 followup: the noclobber claim alone wasn't enough — a concurrent
  # invocation could observe the FIRST instance's `$$` placeholder in the
  # pidfile, see that placeholder pid does NOT belong to a `bun *script`
  # process via `poller_cmd_matches`, treat it as stale, `rm -f` it, and
  # then race past the noclobber-claim itself, spawning a duplicate.
  # Wrap the entire critical section (stale-cleanup + claim + spawn + final
  # pid write) in a portable `mkdir`-based lock so only one starter for a
  # given pidfile can be active at a time. mkdir is atomic on every POSIX
  # filesystem and doesn't require `flock` (which BSD bash lacks).
  local lockdir="${pidfile}.lockd"
  # M17 followup-2: SIGKILL of the parent leaves the lockdir behind, which
  # would block all future spawns until manually removed. A spawn should
  # never take >LOCK_MAX_AGE_S; if we see one older, treat it as crash
  # debris and adopt it. Choose a window comfortably larger than the
  # critical section (~1s) but small enough that a real crash is recovered
  # within seconds.
  local LOCK_MAX_AGE_S=60
  if [ -d "$lockdir" ]; then
    # find -prune -mmin works on macOS+linux. -mmin needs minutes; use
    # stat for portability across BSD and GNU.
    local lock_age
    if lock_age="$(stat -f %m "$lockdir" 2>/dev/null)"; then
      :
    else
      # GNU stat fallback
      lock_age="$(stat -c %Y "$lockdir" 2>/dev/null || echo 0)"
    fi
    local now
    now="$(date +%s)"
    if [ -n "$lock_age" ] && [ "$((now - lock_age))" -gt "$LOCK_MAX_AGE_S" ]; then
      echo "[$name] adopting stale lockdir (age $((now - lock_age))s > ${LOCK_MAX_AGE_S}s); previous starter likely crashed"
      rmdir "$lockdir" 2>/dev/null || true
    fi
  fi
  if ! mkdir "$lockdir" 2>/dev/null; then
    echo "[$name] another start_poller is currently starting; skipping"
    return
  fi
  # Use a subshell + trap so the lockdir is removed even if the body errors.
  (
    trap 'rmdir "$lockdir" 2>/dev/null || true' EXIT
    if [ -f "$pidfile" ]; then
      local existing
      existing="$(cat "$pidfile" 2>/dev/null || true)"
      if poller_is_alive "$existing" && poller_cmd_matches "$existing" "$script"; then
        echo "[$name] already running (pid=$existing)"
        exit 0
      fi
      rm -f "$pidfile"
    fi
    # noclobber retained as belt-and-suspenders — we already hold the
    # mkdir lock, but if the file appears for any other reason this still
    # refuses to overwrite.
    if ! ( set -o noclobber; echo "$$" > "$pidfile" ) 2>/dev/null; then
      local winner
      winner="$(cat "$pidfile" 2>/dev/null || true)"
      echo "[$name] another start_poller already claimed pidfile (pid=$winner); skipping"
      exit 0
    fi
    local logfile="$HOME/.openclaw/logs/poller-${name}.log"
    mkdir -p "$HOME/.openclaw/logs"
    nohup bun "scripts/$script" "$@" >>"$logfile" 2>&1 &
    local child=$!
    disown "$child" 2>/dev/null || true
    echo "$child" > "$pidfile"
    echo "[$name] started (pid=$child), log: $logfile"
  )
  return
}

start_poller acceptance poll-acceptance.ts --interval 30 --digest-at 18:00
start_poller replies     poll-replies.ts    --interval 10
