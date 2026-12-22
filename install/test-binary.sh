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

# Reads the OS keychain through the embedded native module: an entry like the one exwave
# login writes, with no organization in it, put there by another program. CI machines only:
# it replaces, then deletes, the login stored on the machine.
if [ "${TEST_KEYCHAIN:-}" = 1 ]; then
  account="nexus.exwave.net/login"
  login='{"user":{"id":"u1","email":"keychain-test@example.com"},"organizations":[]}'
  case "$(uname -s)" in
    Darwin) security add-generic-password -U -A -s exwave-cli -a "$account" -w "$login" ;;
    *)
      npm install --silent --no-save --prefix "$work/npm" @napi-rs/keyring@2.1.2
      (cd "$work/npm" && node -e 'new (require("@napi-rs/keyring").Entry)("exwave-cli", process.argv[1]).setPassword(process.argv[2])' "$account" "$login")
      ;;
  esac
  # Logout names the login it found, then deletes it.
  expect_code 0 keychain "$bin" logout
  grep -q "Logged out keychain-test@example.com" "$work/keychain.txt" || fail "the login in the OS keychain was not read"
  "$bin" logout >"$work/again.txt" 2>&1 || true
  if grep -q "keychain-test@example.com" "$work/again.txt"; then fail "logout left the login in the keychain"; fi
fi

echo "OK: exwave $version"
