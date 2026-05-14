#!/bin/sh
out="${CODEX_SPAWN_ECHO_OUT:-/dev/stdout}"
echo "$@" > "$out"
