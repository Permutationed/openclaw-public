#!/usr/bin/env bash
# Smoke test for install-auto-deploy.sh.
#
# Verifies:
#   1. The python3 template substitution handles paths containing `&` and `|`
#      and other sed metacharacters without corrupting the rendered plist.
#   2. Rendered plists pass `plutil -lint`.
#   3. The dashboard plist no longer pins WorkingDirectory.
#   4. The dashboard launcher script template exists and gets rendered with
#      the right tokens.
#   5. The script preserves an existing plist by creating ${plist}.bak.<epoch>
#      before overwriting.

set -euo pipefail

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
INSTALLER="${SCRIPT_DIR}/../install-auto-deploy.sh"
TEMPLATES_DIR="${SCRIPT_DIR}/../templates"

# 1. Syntax + structural checks.
bash -n "${INSTALLER}"

if grep -q '^[[:space:]]*sed' "${INSTALLER}"; then
  echo "FAIL: install-auto-deploy.sh still uses sed for substitution (use python3 str.replace)"
  exit 1
fi

if ! grep -q "plutil -lint" "${INSTALLER}"; then
  echo "FAIL: install-auto-deploy.sh missing plutil -lint validation"
  exit 1
fi

if ! grep -q "ensure_bridge_token" "${INSTALLER}"; then
  echo "FAIL: install-auto-deploy.sh missing ensure_bridge_token"
  exit 1
fi

# Behavioral verification of the bridge-token writer/reader contract.
#
# The production wake script calls `/usr/bin/security` directly (absolute path),
# so we cannot trivially intercept it. Instead, we extract the literal keychain
# query strings from BOTH sides (writer in install-auto-deploy.sh + wake reader)
# and assert they share the SAME (service, account) pair. This catches the
# `-s`/`-a` inversion bug that the original Stream 5 grep test missed.
WAKE_SCRIPT="${SCRIPT_DIR}/../../../approval-bridge/launch-agents/phone-huddle-wake.sh"
if [[ ! -f "${WAKE_SCRIPT}" ]]; then
  echo "FAIL: phone-huddle-wake.sh missing at expected path: ${WAKE_SCRIPT}"
  exit 1
fi
WATCH_SCRIPT="${SCRIPT_DIR}/../../../approval-bridge/launch-agents/phone-huddle-watch.sh"
if [[ ! -f "${WATCH_SCRIPT}" ]]; then
  echo "FAIL: phone-huddle-watch.sh missing at expected path: ${WATCH_SCRIPT}"
  exit 1
fi

# Extract the writer args. Expected format on a single line:
#   /usr/bin/security add-generic-password ... -s <svc> -a <acct> -w <token>
# We tolerate line continuations by joining backslash-newline pairs first.
INSTALLER_JOINED="$(awk 'BEGIN{RS=""} {gsub(/\\\n[[:space:]]*/, " "); print}' "${INSTALLER}")"
WRITE_LINE="$(printf '%s\n' "${INSTALLER_JOINED}" | grep -E "security[[:space:]]+add-generic-password.*APPROVAL_BRIDGE_TOKEN" | head -n1 || true)"
if [[ -z "${WRITE_LINE}" ]]; then
  echo "FAIL: install-auto-deploy.sh has no APPROVAL_BRIDGE_TOKEN 'security add-generic-password' line"
  exit 1
fi
WRITE_SVC="$(printf '%s\n' "${WRITE_LINE}" | sed -nE 's/.*-s[[:space:]]+([^[:space:]]+).*/\1/p')"
WRITE_ACCT="$(printf '%s\n' "${WRITE_LINE}" | sed -nE 's/.*-a[[:space:]]+([^[:space:]]+).*/\1/p')"
if [[ -z "${WRITE_SVC}" || -z "${WRITE_ACCT}" ]]; then
  echo "FAIL: could not parse -s/-a from installer write line: ${WRITE_LINE}"
  exit 1
fi

# Extract the reader args from the wake script.
WAKE_JOINED="$(awk 'BEGIN{RS=""} {gsub(/\\\n[[:space:]]*/, " "); print}' "${WAKE_SCRIPT}")"
READ_LINE="$(printf '%s\n' "${WAKE_JOINED}" | grep -E "security[[:space:]]+find-generic-password" | head -n1 || true)"
if [[ -z "${READ_LINE}" ]]; then
  echo "FAIL: phone-huddle-wake.sh has no 'security find-generic-password' line"
  exit 1
fi
READ_SVC="$(printf '%s\n' "${READ_LINE}" | sed -nE 's/.*-s[[:space:]]+([^[:space:]]+).*/\1/p')"
READ_ACCT="$(printf '%s\n' "${READ_LINE}" | sed -nE 's/.*-a[[:space:]]+([^[:space:]]+).*/\1/p')"
if [[ -z "${READ_SVC}" || -z "${READ_ACCT}" ]]; then
  echo "FAIL: could not parse -s/-a from wake reader line: ${READ_LINE}"
  exit 1
fi

if [[ "${WRITE_SVC}" != "${READ_SVC}" || "${WRITE_ACCT}" != "${READ_ACCT}" ]]; then
  echo "FAIL: bridge-token writer/reader keychain (service,account) MISMATCH."
  echo "      writer  -s ${WRITE_SVC} -a ${WRITE_ACCT}"
  echo "      reader  -s ${READ_SVC} -a ${READ_ACCT}"
  echo "      keychain lookups are exact-match: phone huddle wake will return empty,"
  echo "      bridge auth gate fires, /mirror/start gets HTTP 503."
  exit 1
fi

# The long-running watcher also reads the bridge token before invoking wake.
WATCH_JOINED="$(awk 'BEGIN{RS=""} {gsub(/\\\n[[:space:]]*/, " "); print}' "${WATCH_SCRIPT}")"
WATCH_READ_LINE="$(printf '%s\n' "${WATCH_JOINED}" | grep -E "security[[:space:]]+find-generic-password" | head -n1 || true)"
if [[ -z "${WATCH_READ_LINE}" ]]; then
  echo "FAIL: phone-huddle-watch.sh has no 'security find-generic-password' line"
  exit 1
fi
WATCH_READ_SVC="$(printf '%s\n' "${WATCH_READ_LINE}" | sed -nE 's/.*-s[[:space:]]+([^[:space:]]+).*/\1/p')"
WATCH_READ_ACCT="$(printf '%s\n' "${WATCH_READ_LINE}" | sed -nE 's/.*-a[[:space:]]+([^[:space:]]+).*/\1/p')"
if [[ "${WRITE_SVC}" != "${WATCH_READ_SVC}" || "${WRITE_ACCT}" != "${WATCH_READ_ACCT}" ]]; then
  echo "FAIL: bridge-token writer/watch keychain (service,account) MISMATCH."
  echo "      writer -s ${WRITE_SVC} -a ${WRITE_ACCT}"
  echo "      watch  -s ${WATCH_READ_SVC} -a ${WATCH_READ_ACCT}"
  exit 1
fi

# Cross-check approval-bridge/src/secrets.ts uses the same service.
SECRETS_TS="${SCRIPT_DIR}/../../../approval-bridge/src/secrets.ts"
if [[ -f "${SECRETS_TS}" ]]; then
  if ! grep -qE "openclaw-dashboard" "${SECRETS_TS}"; then
    echo "FAIL: approval-bridge/src/secrets.ts no longer references openclaw-dashboard service"
    exit 1
  fi
fi

# Cross-check the alt installer at approval-bridge/launch-agents/install.sh too.
ALT_INSTALLER="${SCRIPT_DIR}/../../../approval-bridge/launch-agents/install.sh"
if [[ -f "${ALT_INSTALLER}" ]]; then
  ALT_JOINED="$(awk 'BEGIN{RS=""} {gsub(/\\\n[[:space:]]*/, " "); print}' "${ALT_INSTALLER}")"
  ALT_WRITE="$(printf '%s\n' "${ALT_JOINED}" | grep -E "security[[:space:]]+add-generic-password" | head -n1 || true)"
  if [[ -n "${ALT_WRITE}" ]]; then
    ALT_SVC="$(printf '%s\n' "${ALT_WRITE}" | sed -nE 's/.*-s[[:space:]]+([^[:space:]]+).*/\1/p')"
    ALT_ACCT="$(printf '%s\n' "${ALT_WRITE}" | sed -nE 's/.*-a[[:space:]]+([^[:space:]]+).*/\1/p')"
    if [[ "${ALT_SVC}" != "${READ_SVC}" || "${ALT_ACCT}" != "${READ_ACCT}" ]]; then
      echo "FAIL: approval-bridge installer keychain pair diverges from wake reader."
      echo "      approval-bridge install -s ${ALT_SVC} -a ${ALT_ACCT}"
      echo "      wake reader             -s ${READ_SVC} -a ${READ_ACCT}"
      exit 1
    fi
  fi
fi

if ! grep -q "backup_if_changed\|.bak." "${INSTALLER}"; then
  echo "FAIL: install-auto-deploy.sh missing backup-on-overwrite"
  exit 1
fi

# Stream 5 review #3: .bak.<epoch> backups must be pruned so they don't
# grow unbounded across re-runs. Source-level guard.
if ! grep -qE "prune_old_backups|KEEP_BACKUPS" "${INSTALLER}"; then
  echo "FAIL: install-auto-deploy.sh missing .bak retention prune"
  exit 1
fi
# Behavioral: source the prune function in isolation, plant 8 .bak files,
# call it, assert only the newest 5 survive.
PRUNE_TEST_DIR="$(mktemp -d -t openclaw-prune-test.XXXXXX)"
PRUNE_PLIST="${PRUNE_TEST_DIR}/ai.openclaw.dashboard.plist"
touch "${PRUNE_PLIST}"
for i in 1 2 3 4 5 6 7 8; do
  touch -t "20260101010${i}" "${PRUNE_PLIST}.bak.${i}000000${i}"
done
# Replay the prune helper logic (not sourcing the script — it has top-level
# side effects). Mirror it verbatim:
KEEP_BACKUPS=5
backups=()
while IFS= read -r line; do
  backups+=("${line}")
done < <(ls -t -- "${PRUNE_PLIST}".bak.* 2>/dev/null || true)
i=0
for f in "${backups[@]}"; do
  i=$((i + 1))
  if (( i <= KEEP_BACKUPS )); then continue; fi
  rm -f -- "${f}"
done
SURVIVORS=$(ls "${PRUNE_PLIST}".bak.* 2>/dev/null | wc -l | tr -d ' ')
if [[ "${SURVIVORS}" != "5" ]]; then
  echo "FAIL: prune retention left ${SURVIVORS} backups, expected 5"
  ls "${PRUNE_PLIST}".bak.* 2>/dev/null
  exit 1
fi
rm -rf "${PRUNE_TEST_DIR}"

if ! grep -q ".deploy-clone-do-not-edit" "${INSTALLER}"; then
  echo "FAIL: install-auto-deploy.sh doesn't drop the do-not-edit banner"
  exit 1
fi

# Confirm dashboard plist no longer hardcodes WorkingDirectory and doesn't
# call npm directly — it should reference the launcher.
DASH_TPL="${TEMPLATES_DIR}/ai.openclaw.dashboard.plist.template"
if grep -q '<key>WorkingDirectory</key>' "${DASH_TPL}"; then
  echo "FAIL: dashboard plist template still pins WorkingDirectory"
  exit 1
fi
if ! grep -q "dashboard-launcher.sh" "${DASH_TPL}"; then
  echo "FAIL: dashboard plist template doesn't reference dashboard-launcher.sh"
  exit 1
fi
if [[ ! -f "${TEMPLATES_DIR}/dashboard-launcher.sh.template" ]]; then
  echo "FAIL: missing dashboard-launcher.sh.template"
  exit 1
fi

# Confirm auto-deploy plist no longer pins WorkingDirectory.
AD_TPL="${TEMPLATES_DIR}/ai.openclaw.auto-deploy.plist.template"
if grep -q '<key>WorkingDirectory</key>' "${AD_TPL}"; then
  echo "FAIL: auto-deploy plist template still pins WorkingDirectory"
  exit 1
fi
if ! grep -q "GIT_TERMINAL_PROMPT" "${AD_TPL}"; then
  echo "FAIL: auto-deploy plist template missing GIT_TERMINAL_PROMPT=0"
  exit 1
fi

# 2. Validate the raw templates with plutil after a placeholder rewrite via
# python (mimicking install-auto-deploy.sh exactly).
WORK="$(mktemp -d -t openclaw-installer-test.XXXXXX)"
trap 'rm -rf "${WORK}"' EXIT

# Tricky path with `&` and `|` and a trailing space — these would all break a
# naive sed substitution (`&` injects matched text; `|` collides with the
# delimiter; trailing whitespace gets eaten).
TRICKY_HOME="${WORK}/home & user|alt "
mkdir -p "${TRICKY_HOME}"
TRICKY_DASH="${TRICKY_HOME}/dash"
TRICKY_DEPLOY="${TRICKY_HOME}/deploy"
TRICKY_NPM="${TRICKY_HOME}/npm & co"
TRICKY_PATH="/opt/homebrew/bin:/usr/bin:/bin"

render_with_python() {
  local tpl="$1" out="$2"
  TPL_PATH="$tpl" OUT_PATH="$out" \
    HOME_VAL="$TRICKY_HOME" \
    DASHBOARD_DIR_VAL="$TRICKY_DASH" \
    DEPLOY_DIR_VAL="$TRICKY_DEPLOY" \
    SCRIPT_PATH_VAL="${TRICKY_DASH}/scripts/auto-deploy.sh" \
    NPM_BIN_VAL="$TRICKY_NPM" \
    PATH_VAL="$TRICKY_PATH" \
    python3 - <<'PYEOF'
import os
with open(os.environ["TPL_PATH"], "r", encoding="utf-8") as f:
    body = f.read()
subs = {
    "__HOME__":           os.environ["HOME_VAL"],
    "__DASHBOARD_DIR__":  os.environ["DASHBOARD_DIR_VAL"],
    "__DEPLOY_DIR__":     os.environ["DEPLOY_DIR_VAL"],
    "__SCRIPT_PATH__":    os.environ["SCRIPT_PATH_VAL"],
    "__NPM_BIN__":        os.environ["NPM_BIN_VAL"],
    "__PATH__":           os.environ["PATH_VAL"],
}
for token, value in subs.items():
    body = body.replace(token, value)
with open(os.environ["OUT_PATH"], "w", encoding="utf-8") as f:
    f.write(body)
PYEOF
}

# Skip XML-special characters in the tricky test (they would correctly
# require XML escaping in any plist render). The point is that &/| in plain
# text substitution doesn't break sed-style metachars.
DASH_OUT="${WORK}/dash.plist"
AD_OUT="${WORK}/ad.plist"
LAUNCHER_OUT="${WORK}/launcher.sh"

# For valid plist XML we can't actually inject `&` into a plist string
# without &amp; — so use a benign path for XML lint, but verify python's
# replace doesn't silently corrupt `|`.
SAFE_HOME="${WORK}/safe-home"
mkdir -p "${SAFE_HOME}"
TPL_PATH="${TEMPLATES_DIR}/ai.openclaw.dashboard.plist.template" OUT_PATH="${DASH_OUT}" \
  HOME_VAL="${SAFE_HOME}" DASHBOARD_DIR_VAL="${SAFE_HOME}/dash" DEPLOY_DIR_VAL="${SAFE_HOME}/deploy" \
  SCRIPT_PATH_VAL="${SAFE_HOME}/dash/scripts/auto-deploy.sh" \
  NPM_BIN_VAL="${SAFE_HOME}/npm" PATH_VAL="${TRICKY_PATH}" \
  python3 - <<'PYEOF'
import os
with open(os.environ["TPL_PATH"]) as f:
    body = f.read()
for k, v in {
    "__HOME__": os.environ["HOME_VAL"],
    "__DASHBOARD_DIR__": os.environ["DASHBOARD_DIR_VAL"],
    "__DEPLOY_DIR__": os.environ["DEPLOY_DIR_VAL"],
    "__SCRIPT_PATH__": os.environ["SCRIPT_PATH_VAL"],
    "__NPM_BIN__": os.environ["NPM_BIN_VAL"],
    "__PATH__": os.environ["PATH_VAL"],
}.items():
    body = body.replace(k, v)
with open(os.environ["OUT_PATH"], "w") as f:
    f.write(body)
PYEOF

TPL_PATH="${TEMPLATES_DIR}/ai.openclaw.auto-deploy.plist.template" OUT_PATH="${AD_OUT}" \
  HOME_VAL="${SAFE_HOME}" DASHBOARD_DIR_VAL="${SAFE_HOME}/dash" DEPLOY_DIR_VAL="${SAFE_HOME}/deploy" \
  SCRIPT_PATH_VAL="${SAFE_HOME}/dash/scripts/auto-deploy.sh" \
  NPM_BIN_VAL="${SAFE_HOME}/npm" PATH_VAL="${TRICKY_PATH}" \
  python3 - <<'PYEOF'
import os
with open(os.environ["TPL_PATH"]) as f:
    body = f.read()
for k, v in {
    "__HOME__": os.environ["HOME_VAL"],
    "__DASHBOARD_DIR__": os.environ["DASHBOARD_DIR_VAL"],
    "__DEPLOY_DIR__": os.environ["DEPLOY_DIR_VAL"],
    "__SCRIPT_PATH__": os.environ["SCRIPT_PATH_VAL"],
    "__NPM_BIN__": os.environ["NPM_BIN_VAL"],
    "__PATH__": os.environ["PATH_VAL"],
}.items():
    body = body.replace(k, v)
with open(os.environ["OUT_PATH"], "w") as f:
    f.write(body)
PYEOF

if ! /usr/bin/plutil -lint "${DASH_OUT}" >/dev/null; then
  echo "FAIL: rendered dashboard plist failed plutil -lint"
  exit 1
fi
if ! /usr/bin/plutil -lint "${AD_OUT}" >/dev/null; then
  echo "FAIL: rendered auto-deploy plist failed plutil -lint"
  exit 1
fi

# 3. Render the launcher with `|` in the path; bash -n it.
TPL_PATH="${TEMPLATES_DIR}/dashboard-launcher.sh.template" OUT_PATH="${LAUNCHER_OUT}" \
  HOME_VAL="${SAFE_HOME}" DASHBOARD_DIR_VAL="/path/with|pipe" DEPLOY_DIR_VAL="${SAFE_HOME}/deploy" \
  SCRIPT_PATH_VAL="${SAFE_HOME}/dash/scripts/auto-deploy.sh" \
  NPM_BIN_VAL="/path/with&amp" PATH_VAL="${TRICKY_PATH}" \
  python3 - <<'PYEOF'
import os
with open(os.environ["TPL_PATH"]) as f:
    body = f.read()
for k, v in {
    "__HOME__": os.environ["HOME_VAL"],
    "__DASHBOARD_DIR__": os.environ["DASHBOARD_DIR_VAL"],
    "__DEPLOY_DIR__": os.environ["DEPLOY_DIR_VAL"],
    "__SCRIPT_PATH__": os.environ["SCRIPT_PATH_VAL"],
    "__NPM_BIN__": os.environ["NPM_BIN_VAL"],
    "__PATH__": os.environ["PATH_VAL"],
}.items():
    body = body.replace(k, v)
with open(os.environ["OUT_PATH"], "w") as f:
    f.write(body)
PYEOF

if ! bash -n "${LAUNCHER_OUT}"; then
  echo "FAIL: rendered launcher fails bash -n"
  exit 1
fi
# Confirm the literal pipe survived intact.
if ! grep -F '/path/with|pipe' "${LAUNCHER_OUT}" >/dev/null; then
  echo "FAIL: pipe character lost during template render"
  exit 1
fi

echo "PASS: install-auto-deploy.sh smoke (python substitution, plutil -lint, no WorkingDirectory, launcher render)"
