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

# Signed out: a command that needs a login fails with exit code 3.
expect_code() { # expect_code CODE NAME command...
  local want="$1" name="$2" code=0
  shift 2
  "$@" >"$work/$name.txt" 2>&1 || code=$?
  cat "$work/$name.txt"
  [ "$code" = "$want" ] || fail "$name: exit $code, expected $want"
}
expect_code 3 signed-out "$bin" api platforms list

# Reaches Exwave over TLS: a bad key is refused, so exit code 3 again.
EXWAVE_API_KEY=exn_invalid expect_code 3 bad-key "$bin" api platforms list
grep -q "401" "$work/bad-key.txt" || fail "a bad key did not get a 401 from Exwave"

# Signs in, reads the login back in another run, and signs out, against a fake Exwave.
# TEST_KEYCHAIN=1 insists on the OS keychain, reached through the embedded native module.
if command -v node >/dev/null; then
  node "$(dirname "$0")/fake-exwave.mjs" "$work/url.txt" &
  fake=$!
  trap 'kill "$fake" 2>/dev/null || true; rm -rf "$work"' EXIT
  for _ in $(seq 50); do [ -s "$work/url.txt" ] && break; sleep 0.2; done
  url="$(cat "$work/url.txt")"
  export EXWAVE_API_URL="$url" EXWAVE_NEXUS_URL="$url" EXWAVE_NEXUS_AUTH_URL="$url/auth"
  expect_code 0 login "$bin" login --no-browser
  grep -q "Logged in as keychain-test@example.com" "$work/login.txt" || fail "login"
  if [ "${TEST_KEYCHAIN:-}" = 1 ]; then grep -q "Keys stored in the system keychain" "$work/login.txt" || fail "the login did not go to the OS keychain"; fi
  expect_code 0 whoami "$bin" whoami
  grep -q "keychain-test@example.com" "$work/whoami.txt" || fail "the stored login was not read back"
  expect_code 0 logout "$bin" logout
  expect_code 0 after "$bin" whoami
  grep -q "Not logged in" "$work/after.txt" || fail "logout left the login behind"
fi

echo "OK: exwave $version"
