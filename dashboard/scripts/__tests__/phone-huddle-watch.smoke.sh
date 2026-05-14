#!/usr/bin/env bash
# Smoke test for approval-bridge/launch-agents/phone-huddle-watch.sh.
# Verifies the exponential backoff scaffolding is in the script and that the
# whole script still parses.

set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
WATCH="${SCRIPT_DIR}/../../../approval-bridge/launch-agents/phone-huddle-watch.sh"

sh -n "${WATCH}"

if ! grep -q "backoff_max" "${WATCH}"; then
  echo "FAIL: phone-huddle-watch.sh missing exponential backoff"
  exit 1
fi
if ! grep -q "backoff=5" "${WATCH}"; then
  echo "FAIL: phone-huddle-watch.sh missing backoff base"
  exit 1
fi
if ! grep -q "absent_exit_after" "${WATCH}"; then
  echo "FAIL: phone-huddle-watch.sh missing absent-log exit guard"
  exit 1
fi

echo "PASS: phone-huddle-watch.sh smoke (exponential backoff present)"
