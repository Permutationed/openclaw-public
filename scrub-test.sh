#!/usr/bin/env bash
# Exit non-zero if any sensitive literal is found in the contractor-facing tree.
# Astraea/Tryastraea brand kept by owner direction. FinalDose kept (decided generic-enough).
set -euo pipefail
cd "$(dirname "$0")"

PATTERNS=(
  'joshuawang0830'
  'joshuawang@stanford'
  'josh@tryastraea'
  'josh29@stanford'
  'joshua\.wang@stanford'
  'Joshua Wang'
  'Joshua S Wang'
  'Sanmay Sarada'
  'ssarada@stanford'
  'SSarada@Stanford'
  'Maggie Chen'
  'Joseph Habis'
  '\bMaggie\b'
  '\bSanmay\b'
  '\bJoshua\b'
  '192\.222\.53\.63'
  '805-410-0163'
  '510-306-8295'
  '/Users/joshuawang'
  'mac-mini\.local'
  'com\.joshuawang'
  'Permutationed/'
  'ADAMtoTFL'
  'sk-[A-Za-z0-9]{20,}'
  'ghp_[A-Za-z0-9]{20,}'
  'xoxb-[A-Za-z0-9-]{20,}'
  'AKIA[0-9A-Z]{16}'
  'AIza[0-9A-Za-z_-]{30,}'
)

fail=0
for p in "${PATTERNS[@]}"; do
  hits=$(grep -RIn -E "$p" \
    --include='*.ts' --include='*.tsx' --include='*.json' \
    --include='*.md' --include='*.html' --include='*.sh' \
    --include='*.yaml' --include='*.yml' --include='*.plist' \
    --exclude-dir=node_modules --exclude-dir=.git \
    --exclude-dir=.next --exclude-dir=dist \
    --exclude=scrub-test.sh \
    . 2>/dev/null || true)
  if [ -n "$hits" ]; then
    echo "FAIL: pattern '$p' matched:"
    echo "$hits" | head -20
    echo "---"
    fail=1
  fi
done

if grep -RIn -E '"(apiKey|token|botToken)"[[:space:]]*:[[:space:]]*"[^"<R]' \
   --include='*.json' --exclude-dir=node_modules --exclude-dir=.git \
   . 2>/dev/null \
   | grep -v '"<REDACTED>"' | grep -v '"test-' | grep -v 'example.com' | grep -v 'astraea.example'; then
  echo "FAIL: a JSON apiKey/token/botToken slot looks like a real value."
  fail=1
fi

if [ $fail -eq 0 ]; then
  echo "PASS: no sensitive literals found."
fi
exit $fail
