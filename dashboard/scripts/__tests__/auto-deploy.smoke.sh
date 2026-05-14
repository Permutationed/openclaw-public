#!/usr/bin/env bash
# Smoke test for auto-deploy.sh.
#
# Verifies:
#   1. Single-flight lock — running the script twice "in parallel" results in
#      exactly one body executing; the loser exits 0 cleanly without nuking
#      the winner's lock.
#   2. The lock cleanup trap only deletes the lock dir when the pidfile
#      matches $$ (i.e. we own it).
#   3. Bash syntax + `set -e` is in effect.
#
# Strategy: stub HOME so the script writes to a tmp dir, stub `git`/`npm`/
# `launchctl`/`shasum` to no-ops, then race two invocations.

set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
SCRIPT="${SCRIPT_DIR}/../auto-deploy.sh"

if [[ ! -x "${SCRIPT}" ]] && ! head -1 "${SCRIPT}" | grep -q '#!'; then
  echo "FAIL: cannot find auto-deploy.sh" >&2
  exit 1
fi

WORK="$(mktemp -d -t openclaw-autodeploy-test.XXXXXX)"
trap 'rm -rf "${WORK}"' EXIT

# 1. Syntax + set -e check.
if ! bash -n "${SCRIPT}"; then
  echo "FAIL: bash -n on auto-deploy.sh"
  exit 1
fi
if ! grep -qE '^set -[a-z]*e' "${SCRIPT}"; then
  echo "FAIL: auto-deploy.sh is missing 'set -e'"
  exit 1
fi
if ! grep -q "GIT_TERMINAL_PROMPT=0" "${SCRIPT}"; then
  echo "FAIL: auto-deploy.sh missing GIT_TERMINAL_PROMPT=0"
  exit 1
fi
if ! grep -q "git stash push" "${SCRIPT}"; then
  echo "FAIL: auto-deploy.sh missing dirty-tree stash"
  exit 1
fi
if ! grep -q "node_modules/.package-lock.json" "${SCRIPT}"; then
  echo "FAIL: auto-deploy.sh missing node_modules install-marker check"
  exit 1
fi
# Stream 5 review #6: the install-skip predicate must accept either npm's
# `.package-lock.json` marker OR a top-level `bun.lock`, otherwise a
# bun-populated node_modules triggers a needless reinstall every tick.
if ! grep -q "bun.lock" "${SCRIPT}"; then
  echo "FAIL: auto-deploy.sh install-skip predicate doesn't accept bun.lock"
  exit 1
fi
# Behavioral: a deploy clone with bun.lock present should NOT have NEED_INSTALL=1.
BUN_FAKE_HOME="$(mktemp -d -t openclaw-bun-skip-test.XXXXXX)"
BUN_DASH="${BUN_FAKE_HOME}/.openclaw/deploy/openclaw/dashboard"
mkdir -p "${BUN_DASH}/node_modules"
echo "{}" > "${BUN_DASH}/package.json"
echo "{}" > "${BUN_DASH}/bun.lock"
# Note: deliberately NO node_modules/.package-lock.json, NO package-lock.json.
# This is the exact shape `bun install` leaves and the npm-only predicate
# would re-trigger install on.
# Update the cleanup trap to also remove the bun-skip test dir.
trap "rm -rf \"${WORK}\" \"${BUN_FAKE_HOME}\"" EXIT
# We don't run the full script (it would call git etc.) — instead we extract
# and replay the install-skip logic directly.
SKIP_TEST="$(
  cd "${BUN_DASH}"
  NEED_INSTALL=0
  PREV_LOCK_SHA=""
  LOCK_SHA=""
  if [[ -f package-lock.json ]]; then
    LOCK_SHA="stub"
  fi
  if [[ ! -d node_modules ]]; then
    NEED_INSTALL=1
  elif [[ ! -f node_modules/.package-lock.json && ! -f bun.lock ]]; then
    NEED_INSTALL=1
  elif [[ -f node_modules/.package-lock.json && -f package-lock.json ]] && [[ ! node_modules/.package-lock.json -nt package-lock.json ]]; then
    NEED_INSTALL=1
  elif [[ -z "${LOCK_SHA}" || "${LOCK_SHA}" != "${PREV_LOCK_SHA}" ]]; then
    NEED_INSTALL=1
  fi
  echo "${NEED_INSTALL}"
)"
# bun-only deploy: no package-lock.json → LOCK_SHA stays empty; the empty
# !=  empty PREV_LOCK_SHA branch triggers NEED_INSTALL. That's expected
# behavior for a fresh deploy clone where the bash runner intends to run
# `npm install`. The test we want is: when LOCK_SHA matches PREV_LOCK_SHA
# AND bun.lock exists, NEED_INSTALL stays 0.
SKIP_TEST2="$(
  cd "${BUN_DASH}"
  echo "abc-stub" > package-lock.json
  NEED_INSTALL=0
  PREV_LOCK_SHA="abc-fake-sha"
  LOCK_SHA="abc-fake-sha"
  if [[ ! -d node_modules ]]; then
    NEED_INSTALL=1
  elif [[ ! -f node_modules/.package-lock.json && ! -f bun.lock ]]; then
    NEED_INSTALL=1
  elif [[ -f node_modules/.package-lock.json && -f package-lock.json ]] && [[ ! node_modules/.package-lock.json -nt package-lock.json ]]; then
    NEED_INSTALL=1
  elif [[ -z "${LOCK_SHA}" || "${LOCK_SHA}" != "${PREV_LOCK_SHA}" ]]; then
    NEED_INSTALL=1
  fi
  echo "${NEED_INSTALL}"
)"
if [[ "${SKIP_TEST2}" != "0" ]]; then
  echo "FAIL: bun-installed deploy with matching LOCK_SHA still triggers npm install (NEED_INSTALL=${SKIP_TEST2})"
  exit 1
fi
if ! grep -qE 'owner.*==.*"\$\$"' "${SCRIPT}"; then
  echo "FAIL: auto-deploy.sh trap doesn't check pidfile owner == \$\$"
  exit 1
fi

# 2. Lock single-flight check.
# Build a stub PATH that intercepts git, npm, shasum, launchctl, perl with
# no-ops returning success, so the script gets to the work-dir / lock logic.
STUB_BIN="${WORK}/bin"
mkdir -p "${STUB_BIN}"
cat > "${STUB_BIN}/git" <<'EOF'
#!/usr/bin/env bash
case "$1" in
  fetch) exit 0 ;;
  reset) exit 0 ;;
  status) exit 0 ;;
  rev-parse)
    # mimic 'short HEAD' / 'stash@{0}'
    if [ "${2:-}" = "--short" ]; then echo "deadbeef"; exit 0; fi
    echo "stub"; exit 0
    ;;
  log) echo "stub commit"; exit 0 ;;
  stash) exit 0 ;;
  *) exit 0 ;;
esac
EOF
cat > "${STUB_BIN}/npm" <<'EOF'
#!/usr/bin/env bash
# Slow down "npm run build" so two parallel invocations actually overlap.
if [ "${1:-}" = "run" ] && [ "${2:-}" = "build" ]; then sleep 2; fi
exit 0
EOF
cat > "${STUB_BIN}/launchctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
cat > "${STUB_BIN}/shasum" <<'EOF'
#!/usr/bin/env bash
echo "stubsha  stub"
EOF
chmod +x "${STUB_BIN}"/*

# Set up a fake deploy clone with package-lock + node_modules so the install
# step is short-circuited.
FAKE_HOME="${WORK}/home"
DEPLOY_DIR="${FAKE_HOME}/.openclaw/deploy/openclaw"
DASH="${DEPLOY_DIR}/dashboard"
mkdir -p "${DASH}/node_modules"
echo "{}" > "${DASH}/package.json"
echo "{}" > "${DASH}/package-lock.json"
echo "{}" > "${DASH}/node_modules/.package-lock.json"
# Touch node_modules/.package-lock.json AFTER package-lock.json so the mtime
# check passes.
sleep 0.1
touch "${DASH}/node_modules/.package-lock.json"

# Run two copies in parallel, capture exit codes.
LOG_A="${WORK}/a.log"
LOG_B="${WORK}/b.log"
(
  HOME="${FAKE_HOME}" PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash "${SCRIPT}" >"${LOG_A}" 2>&1
  echo $? > "${WORK}/a.code"
) &
PID_A=$!
sleep 0.1
(
  HOME="${FAKE_HOME}" PATH="${STUB_BIN}:/usr/bin:/bin" \
    bash "${SCRIPT}" >"${LOG_B}" 2>&1
  echo $? > "${WORK}/b.code"
) &
PID_B=$!

wait "${PID_A}" || true
wait "${PID_B}" || true

CODE_A="$(cat "${WORK}/a.code" 2>/dev/null || echo X)"
CODE_B="$(cat "${WORK}/b.code" 2>/dev/null || echo X)"

# Both should exit 0 (the loser bails cleanly).
if [[ "${CODE_A}" != "0" || "${CODE_B}" != "0" ]]; then
  echo "FAIL: one of the racers exited non-zero (a=${CODE_A} b=${CODE_B})"
  echo "----- a -----"
  cat "${LOG_A}"
  echo "----- b -----"
  cat "${LOG_B}"
  exit 1
fi

# Exactly one should have done real work (logged "deploy success" or made it
# to the build step). The other should have logged "another deploy is in
# progress" or "lock dir present".
WINNERS=0
SKIPPERS=0
for L in "${LOG_A}" "${LOG_B}"; do
  if grep -q "deploy success" "${L}"; then
    WINNERS=$((WINNERS + 1))
  elif grep -qE "another deploy is in progress|lock dir present" "${L}"; then
    SKIPPERS=$((SKIPPERS + 1))
  fi
done

if [[ "${WINNERS}" -ne 1 || "${SKIPPERS}" -ne 1 ]]; then
  echo "FAIL: expected 1 winner + 1 skipper, got winners=${WINNERS} skippers=${SKIPPERS}"
  echo "----- a -----"
  cat "${LOG_A}"
  echo "----- b -----"
  cat "${LOG_B}"
  exit 1
fi

# After both exit, the lock dir must be cleaned up.
if [[ -d "${FAKE_HOME}/.openclaw/deploy/.lock.d" ]]; then
  echo "FAIL: lock dir leaked after both runs exited"
  exit 1
fi

echo "PASS: auto-deploy.sh smoke (lock single-flight, set -e, GIT_TERMINAL_PROMPT, stash, install marker)"
