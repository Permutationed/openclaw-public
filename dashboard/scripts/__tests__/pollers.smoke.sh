#!/usr/bin/env bash
# Smoke test for start-pollers.sh / stop-pollers.sh.
#
# Verifies:
#   1. PID files live in ~/.openclaw/run/, not /tmp.
#   2. stop-pollers.sh refuses to kill a PID whose `ps -o command=` doesn't
#      match the expected `bun scripts/poll-*.ts` pattern.
#   3. Both scripts pass `bash -n`.
#   4. start-pollers.sh disowns the background child.

set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
START="${SCRIPT_DIR}/../start-pollers.sh"
STOP="${SCRIPT_DIR}/../stop-pollers.sh"
HELPER="${SCRIPT_DIR}/../lib/poller-pid.sh"

bash -n "${START}"
bash -n "${STOP}"
bash -n "${HELPER}"

# 1. Pid dir is .openclaw/run, not /tmp.
if grep -q '/tmp/openclaw-poller' "${START}" "${STOP}" "${HELPER}"; then
  echo "FAIL: pollers still write pidfiles under /tmp"
  exit 1
fi
if ! grep -q '.openclaw/run' "${HELPER}"; then
  echo "FAIL: poller helper doesn't reference ~/.openclaw/run/"
  exit 1
fi

# 2. Both scripts must route command validation through the shared helper,
# which does the actual `ps -o command=` check.
if ! grep -q "ps -o command=" "${HELPER}"; then
  echo "FAIL: poller helper missing ps -o command= validation"
  exit 1
fi

# 3. start-pollers.sh disowns the bg child.
if ! grep -q 'disown' "${START}"; then
  echo "FAIL: start-pollers.sh missing disown"
  exit 1
fi

# 3b. M17: start-pollers.sh atomically claims the pidfile via
# `set -o noclobber` so two concurrent invocations cannot both pass the
# existence check and spawn duplicate workers.
if ! grep -q 'noclobber' "${START}"; then
  echo "FAIL: start-pollers.sh missing atomic noclobber pidfile claim (M17)"
  exit 1
fi

# 4. Behavior test: stub HOME, write a pidfile pointing at a long-running
# process whose command line is NOT bun scripts/poll-*.ts (use sleep), and
# confirm stop-pollers.sh refuses to kill it.
WORK="$(mktemp -d -t openclaw-pollers-test.XXXXXX)"
trap 'rm -rf "${WORK}"; if [ -n "${VICTIM_PID:-}" ]; then kill "${VICTIM_PID}" 2>/dev/null || true; fi' EXIT

FAKE_HOME="${WORK}"
PID_DIR="${FAKE_HOME}/.openclaw/run"
mkdir -p "${PID_DIR}"

# Spawn a victim sleep that we definitely should NOT kill.
sleep 60 &
VICTIM_PID=$!

echo "${VICTIM_PID}" > "${PID_DIR}/poller-acceptance.pid"

OUT="$(HOME="${FAKE_HOME}" bash "${STOP}" 2>&1)"
if echo "${OUT}" | grep -q "stopped (pid=${VICTIM_PID})"; then
  echo "FAIL: stop-pollers.sh killed an unrelated pid"
  echo "${OUT}"
  exit 1
fi
if ! echo "${OUT}" | grep -q "not our poller\|cmd mismatch"; then
  echo "FAIL: stop-pollers.sh didn't refuse mismatched cmd (got: ${OUT})"
  exit 1
fi

# Victim should still be alive.
if ! kill -0 "${VICTIM_PID}" 2>/dev/null; then
  echo "FAIL: victim process was killed despite cmd mismatch"
  exit 1
fi

echo "PASS: pollers smoke (~/.openclaw/run/, ps validation, disown, victim survives)"
