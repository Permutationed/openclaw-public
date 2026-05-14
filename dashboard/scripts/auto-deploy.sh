#!/usr/bin/env bash
# Hourly auto-deploy: pull main, build, restart the dashboard LaunchAgent,
# and write a JSON status file the dashboard UI reads.
#
# Layout established by install-auto-deploy.sh:
#   ~/.openclaw/deploy/openclaw/          ← git clone (<owner>/openclaw, main)
#   ~/.openclaw/deploy/openclaw/dashboard ← cwd
#   ~/.openclaw/dashboard/deploy-status.json
#   ~/.openclaw/logs/auto-deploy.log

set -euo pipefail

OPENCLAW_DIR="${HOME}/.openclaw"
DEPLOY_DIR="${OPENCLAW_DIR}/deploy/openclaw"
DASHBOARD_DIR="${DEPLOY_DIR}/dashboard"
STATUS_FILE="${OPENCLAW_DIR}/dashboard/deploy-status.json"
LOG_DIR="${OPENCLAW_DIR}/logs"
LOG_FILE="${LOG_DIR}/auto-deploy.log"
LOCK_FILE="${OPENCLAW_DIR}/deploy/.lock"
DASHBOARD_LABEL="ai.openclaw.dashboard"

# `python3` is required for atomic status JSON writes. macOS 12+ ships
# /usr/bin/python3 (Xcode CLT), but be loud if it's missing rather than
# silently swallowing the failure inside heredocs.
if ! command -v python3 >/dev/null 2>&1; then
  printf '[%s] python3 missing on PATH; aborting\n' \
    "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" >&2
  exit 1
fi

# git fetch from a launchd context has no TTY — force any auth prompt to fail
# fast instead of hanging the agent.
export GIT_TERMINAL_PROMPT=0
export GIT_ASKPASS=/usr/bin/false

mkdir -p "${OPENCLAW_DIR}/deploy" "${OPENCLAW_DIR}/dashboard" "${LOG_DIR}"

UID_NUM=$(id -u)
START_EPOCH_MS=$(perl -MTime::HiRes=time -e 'printf("%d\n", time() * 1000)' 2>/dev/null || echo "$(($(date +%s) * 1000))")
START_ISO=$(date -u +"%Y-%m-%dT%H:%M:%SZ")
TRIGGER="${AUTO_DEPLOY_TRIGGER:-cron}"
STASH_REF=""

log() {
  printf "[%s] %s\n" "$(date -u +"%Y-%m-%dT%H:%M:%SZ")" "$*" | tee -a "${LOG_FILE}" >&2
}

write_status() {
  # write_status STATUS STEP ERROR_MSG
  local status="$1"
  local step="$2"
  local err="$3"
  local now_ms
  now_ms=$(perl -MTime::HiRes=time -e 'printf("%d\n", time() * 1000)' 2>/dev/null || echo "$(($(date +%s) * 1000))")
  local duration=$((now_ms - START_EPOCH_MS))
  local finished_iso
  finished_iso=$(date -u +"%Y-%m-%dT%H:%M:%SZ")

  if ! AD_STATUS="$status" \
       AD_STEP="$step" \
       AD_ERR="$err" \
       AD_STARTED="$START_ISO" \
       AD_FINISHED="$finished_iso" \
       AD_DURATION_MS="$duration" \
       AD_SHA="${SHA:-}" \
       AD_BRANCH="${BRANCH:-main}" \
       AD_COMMIT_DATE="${COMMIT_DATE:-}" \
       AD_COMMIT_MSG="${COMMIT_MSG:-}" \
       AD_TRIGGER="$TRIGGER" \
       AD_LOCK_SHA="${LOCK_SHA:-}" \
       AD_STATUS_FILE="$STATUS_FILE" \
       AD_STASH_REF="${STASH_REF:-}" \
       python3 - <<'PYEOF'
import json, os, sys
data = {
    "status": os.environ["AD_STATUS"],
    "startedAt": os.environ["AD_STARTED"],
    "finishedAt": os.environ["AD_FINISHED"],
    "durationMs": int(os.environ["AD_DURATION_MS"]),
    "step": os.environ["AD_STEP"],
    "sha": os.environ["AD_SHA"],
    "branch": os.environ["AD_BRANCH"],
    "commitDate": os.environ["AD_COMMIT_DATE"],
    # Truncate in python (codepoint-aware) so we never split a multi-byte UTF-8
    # sequence — head -c truncates by bytes and corrupts emoji / accented chars.
    "commitMessage": os.environ["AD_COMMIT_MSG"][:200],
    "trigger": os.environ["AD_TRIGGER"],
    "packageLockSha": os.environ["AD_LOCK_SHA"],
}
err = os.environ["AD_ERR"]
if err:
    data["error"] = err
stash = os.environ.get("AD_STASH_REF", "")
if stash:
    data["stashRef"] = stash
path = os.environ["AD_STATUS_FILE"]
os.makedirs(os.path.dirname(path), exist_ok=True)
tmp = path + ".tmp"
with open(tmp, "w") as f:
    json.dump(data, f, indent=2, ensure_ascii=False)
os.replace(tmp, path)
PYEOF
  then
    log "write_status python heredoc failed (status=${status} step=${step})"
    return 1
  fi
}

# Single-flight lock — `mkdir` is the *sole* atomic gate. Any failure (EEXIST,
# stale lock, permission denied) aborts cleanly with exit 0; the next launchd
# tick is a chance to recover. We do NOT delete and recreate the lock dir on
# stale-pid detection — that races with concurrent reclaim attempts.
LOCK_DIR="${LOCK_FILE}.d"
if ! mkdir "${LOCK_DIR}" 2>/dev/null; then
  OWNER=""
  if [[ -f "${LOCK_DIR}/pid" ]]; then
    OWNER=$(cat "${LOCK_DIR}/pid" 2>/dev/null || echo "")
  fi
  if [[ -n "${OWNER}" ]] && kill -0 "${OWNER}" 2>/dev/null; then
    log "another deploy is in progress (pid ${OWNER}); skipping"
  else
    # Stale pid (or unreadable). Don't try to reclaim — let an operator clean
    # up the dir manually. Continuing to `rm -rf` here re-introduces the
    # TOCTOU race we just fixed.
    log "lock dir present but pid is stale or unreadable (${OWNER:-empty}); will retry next tick. To force: rm -rf ${LOCK_DIR}"
  fi
  exit 0
fi
echo "$$" > "${LOCK_DIR}/pid"

# Only release the lock if we actually own it. A trap that unconditionally
# rm -rf's would nuke a sibling process's lock if the OS recycled our PID.
cleanup_lock() {
  local owner=""
  if [[ -f "${LOCK_DIR}/pid" ]]; then
    owner=$(cat "${LOCK_DIR}/pid" 2>/dev/null || echo "")
  fi
  if [[ "${owner}" == "$$" ]]; then
    rm -rf "${LOCK_DIR}"
  fi
}
trap cleanup_lock EXIT

if [[ ! -d "${DASHBOARD_DIR}" ]]; then
  log "dashboard dir missing at ${DASHBOARD_DIR}; run install-auto-deploy.sh first"
  write_status "failed" "init" "deploy dir missing — run install-auto-deploy.sh" || true
  exit 1
fi

if ! cd "${DASHBOARD_DIR}/.."; then
  log "cannot cd to deploy dir"
  write_status "failed" "init" "cannot cd to ${DEPLOY_DIR}" || true
  exit 1
fi

# Capture previous package-lock sha so we only npm install when it changes.
PREV_LOCK_SHA=""
if [[ -f "${STATUS_FILE}" ]]; then
  PREV_LOCK_SHA=$(python3 - "${STATUS_FILE}" <<'PYEOF' 2>/dev/null || true
import json, sys
try:
    with open(sys.argv[1]) as f:
        print(json.load(f).get("packageLockSha", ""))
except Exception:
    print("")
PYEOF
)
fi

write_status "running" "fetch" "" || true

log "git fetch origin main"
if ! git fetch --quiet origin main; then
  log "git fetch failed"
  write_status "failed" "fetch" "git fetch origin main failed" || true
  exit 1
fi

# Before the destructive `git reset --hard`, check for local changes (staged,
# unstaged, untracked) and stash them so a curious operator who poked at the
# clone never silently loses work. Surface the resulting stash ref in the
# status JSON so the dashboard can advertise it.
DIRTY=$(git status --porcelain 2>/dev/null || true)
if [[ -n "${DIRTY}" ]]; then
  log "deploy clone has local modifications; stashing before reset"
  STASH_MSG="auto-deploy stash $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
  if git stash push --include-untracked -m "${STASH_MSG}" >>"${LOG_FILE}" 2>&1; then
    STASH_REF=$(git rev-parse --quiet --verify stash@{0} 2>/dev/null || echo "")
    log "stashed local changes as ${STASH_REF:-stash@{0}} (${STASH_MSG})"
  else
    log "git stash failed; refusing to reset to avoid data loss"
    write_status "failed" "stash" "git stash failed; deploy clone has local changes — see log" || true
    exit 1
  fi
fi

log "git reset --hard origin/main"
if ! git reset --hard origin/main >>"${LOG_FILE}" 2>&1; then
  log "git reset failed"
  write_status "failed" "reset" "git reset --hard origin/main failed" || true
  exit 1
fi

SHA=$(git rev-parse --short HEAD)
BRANCH="main"
COMMIT_DATE=$(git log -1 --format=%cI)
# Don't byte-truncate UTF-8; pass the full subject through and let the python
# in write_status do codepoint-safe slicing.
COMMIT_MSG=$(git log -1 --format=%s | tr -d '\n')

log "head ${SHA} (${COMMIT_DATE}) — ${COMMIT_MSG}"

if ! cd "${DASHBOARD_DIR}"; then
  log "cannot cd to dashboard dir"
  write_status "failed" "init" "cannot cd to ${DASHBOARD_DIR}" || true
  exit 1
fi

LOCK_SHA=""
if [[ -f package-lock.json ]]; then
  LOCK_SHA=$(shasum -a 256 package-lock.json | awk '{print $1}')
fi

# Decide whether we *must* run install regardless of lock-sha:
#   - node_modules is missing or has no install marker (npm OR bun)
#   - npm's install marker is older than package-lock.json
#   - LOCK_SHA differs from previously-recorded value
#
# Stream 5 review #6: accept either npm's `.package-lock.json` install marker
# OR bun's top-level `bun.lock`. Hard-coding npm-only meant a deploy clone
# populated by `bun install` rebuilt every hourly tick (and `npm install`
# clobbered bun's symlink layout). The deploy script still uses `npm install`
# below, but the SKIP predicate must be permissive enough to recognize a
# pre-populated bun tree as "installed".
NEED_INSTALL=0
if [[ ! -d node_modules ]]; then
  NEED_INSTALL=1
elif [[ ! -f node_modules/.package-lock.json && ! -f bun.lock ]]; then
  # No install marker at all — neither npm nor bun.
  NEED_INSTALL=1
elif [[ -f node_modules/.package-lock.json && -f package-lock.json ]] && [[ ! node_modules/.package-lock.json -nt package-lock.json ]]; then
  # npm install marker is older than package-lock.json — install is required
  # to catch up. Only check the npm-marker case here; bun.lock paths don't
  # touch node_modules/.package-lock.json so we leave them to the LOCK_SHA
  # branch.
  NEED_INSTALL=1
elif [[ -z "${LOCK_SHA}" || "${LOCK_SHA}" != "${PREV_LOCK_SHA}" ]]; then
  NEED_INSTALL=1
fi

write_status "running" "install" "" || true
if [[ "${NEED_INSTALL}" -eq 0 ]]; then
  log "package-lock unchanged and node_modules present; skipping npm install"
else
  log "npm install (lock changed: ${PREV_LOCK_SHA:-none} -> ${LOCK_SHA:-none}; node_modules present: $([[ -d node_modules ]] && echo yes || echo no))"
  if ! npm install --no-audit --no-fund >>"${LOG_FILE}" 2>&1; then
    log "npm install failed"
    write_status "failed" "install" "npm install failed — see log" || true
    exit 1
  fi
fi

write_status "running" "build" "" || true
log "npm run build (BUILD_SHA=${SHA})"
export NEXT_PUBLIC_BUILD_SHA="${SHA}"
export NEXT_PUBLIC_BUILD_BRANCH="${BRANCH}"
export NEXT_PUBLIC_BUILD_DATE="${COMMIT_DATE}"
export OPENCLAW_LOCAL_TRUSTED="${OPENCLAW_LOCAL_TRUSTED:-true}"
if ! npm run build >>"${LOG_FILE}" 2>&1; then
  log "npm run build failed"
  write_status "failed" "build" "npm run build failed — see log" || true
  exit 1
fi

write_status "running" "restart" "" || true
log "launchctl kickstart ${DASHBOARD_LABEL}"
if /bin/launchctl kickstart -k "gui/${UID_NUM}/${DASHBOARD_LABEL}" >>"${LOG_FILE}" 2>&1; then
  log "dashboard restarted"
else
  # Not fatal during the very first deploy — the dashboard plist may not exist yet
  # if the user hasn't bootstrapped it. Log and keep going.
  log "kickstart returned non-zero (dashboard plist may not be loaded yet)"
fi

write_status "success" "done" "" || true
log "deploy success ${SHA}"
exit 0
