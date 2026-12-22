#!/usr/bin/env bash
# Checks that a standalone binary works on this machine, without signing in:
#
#   bash install/test-binary.sh <path to the exwave binary>
set -euo pipefail

bin="$1"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export EXWAVE_ASCII=1 NO_COLOR=1
unset EXWAVE_API_KEY || true

fail() { echo "FAIL: $*" >&2; exit 1; }

version="$("$bin" --version)"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || fail "--version printed: $version"
"$bin" --help >"$work/help.txt"
grep -q "exwave: the Exwave command line" "$work/help.txt" || fail "--help"

# The starter template is embedded, and written to the per-user cache.
mkdir "$work/game"
(cd "$work/game" && "$bin" functions new hello)
[ -f "$work/game/functions/hello/index.ts" ] || fail "functions new wrote no function"

# Reads the OS keychain through its native module: signed out, so exit code 3.
set +e
"$bin" whoami >"$work/whoami.txt" 2>&1
code=$?
set -e
cat "$work/whoami.txt"
[ "$code" = 3 ] || fail "whoami signed out: exit $code, expected 3"
if grep -qiE "keychain is not available|native|cannot find module" "$work/whoami.txt"; then fail "the OS keychain did not load"; fi

# Reaches Exwave over TLS: a bad key is refused (401), so exit code 3 again.
set +e
EXWAVE_API_KEY=exn_invalid "$bin" whoami >"$work/key.txt" 2>&1
code=$?
set -e
cat "$work/key.txt"
[ "$code" = 3 ] || fail "whoami with a bad key: exit $code, expected 3"

echo "OK: exwave $version"
