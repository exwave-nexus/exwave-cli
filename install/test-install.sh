#!/bin/sh
# Runs install.sh against real GitHub releases in throwaway HOME folders and checks what it
# prints. It downloads the binary several times (about 100 MB each), so it is not part of CI.
#
#   sh install/test-install.sh             # old = 0.5.0, new = the latest release
#   OLD=0.5.0 NEW=0.6.0 sh install/test-install.sh
#   VERBOSE=1 sh install/test-install.sh   # also print each run's output
# shellcheck disable=SC2016 # some patterns hold a literal $HOME
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
script="$here/install.sh"
OLD="${OLD:-0.5.0}"
NEW="${NEW:-}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT INT TERM
failures=0

# run NAME HOME [VAR=value...]: runs install.sh with a clean environment, without a terminal.
run() {
  name="$1" home="$2"
  shift 2
  mkdir -p "$home"
  set +e
  env -i HOME="$home" PATH=/usr/bin:/bin SHELL=/bin/zsh LANG=en_US.UTF-8 TERM=xterm-256color \
    ${NEW:+EXWAVE_VERSION=$NEW} "$@" sh "$script" >"$work/$name.out" 2>"$work/$name.err"
  echo $? >"$work/$name.code"
  set -e
  if [ "${VERBOSE:-}" = 1 ]; then
    printf '\n----- %s -----\n' "$name"
    cat "$work/$name.out" "$work/$name.err"
  fi
}

# run_tty NAME HOME [VAR=value...]: the same, on a pseudo-terminal (for colour).
run_tty() {
  name="$1" home="$2"
  shift 2
  mkdir -p "$home"
  env -i HOME="$home" PATH=/usr/bin:/bin SHELL=/bin/zsh LANG=en_US.UTF-8 TERM=xterm-256color \
    ${NEW:+EXWAVE_VERSION=$NEW} "$@" script -qec "sh '$script'" /dev/null >"$work/$name.out" 2>&1 || true
  if [ "${VERBOSE:-}" = 1 ]; then
    printf '\n----- %s -----\n' "$name"
    cat "$work/$name.out"
  fi
}

expect() { # expect NAME PATTERN: the run's output has a line matching PATTERN
  if grep -q -- "$2" "$work/$1.out" "$work/$1.err" 2>/dev/null; then :; else
    printf 'FAIL %s: no line matching %s\n' "$1" "$2"
    failures=$((failures + 1))
  fi
}
reject() { # reject NAME PATTERN: no line of the run's output matches PATTERN
  if grep -q -- "$2" "$work/$1.out" "$work/$1.err" 2>/dev/null; then
    printf 'FAIL %s: unexpected line matching %s\n' "$1" "$2"
    failures=$((failures + 1))
  fi
}
code() { # code NAME N
  if [ "$(cat "$work/$1.code")" != "$2" ]; then
    printf 'FAIL %s: exit code %s, expected %s\n' "$1" "$(cat "$work/$1.code")" "$2"
    failures=$((failures + 1))
  fi
}

esc="$(printf '\033')"
h="$work/home"

# A first install.
run fresh "$h"
code fresh 0
expect fresh '^exwave installer$'
expect fresh '^  ✓ Downloaded exwave [0-9.]* for '
expect fresh '^  ✓ Checksum verified$'
expect fresh '^  ✓ Installed in ~/.exwave/bin$'
expect fresh '^  ✓ Added ~/.exwave/bin to PATH in ~/.zshrc$'
expect fresh '^  exwave init     in your game folder$'
expect fresh '^Open a new terminal first, or run: export PATH="\$HOME/.exwave/bin:\$PATH"$'
reject fresh "$esc"
[ -x "$h/.exwave/bin/exwave" ] || { echo "FAIL fresh: no binary"; failures=$((failures + 1)); }
[ "$(grep -c '.exwave/bin' "$h/.zshrc")" = 1 ] || { echo "FAIL fresh: .zshrc"; failures=$((failures + 1)); }

# The same version again: no rewrite, no second PATH line.
before="$(ls -li "$h/.exwave/bin/exwave")"
run same "$h"
code same 0
expect same '^  ✓ Already up to date in ~/.exwave/bin$'
expect same '^  ✓ ~/.exwave/bin is already on your PATH in ~/.zshrc$'
[ "$before" = "$(ls -li "$h/.exwave/bin/exwave")" ] || { echo "FAIL same: binary rewritten"; failures=$((failures + 1)); }
[ "$(grep -c '.exwave/bin' "$h/.zshrc")" = 1 ] || { echo "FAIL same: .zshrc changed"; failures=$((failures + 1)); }

# An update from an older release.
h2="$work/home-update"
run old "$h2" EXWAVE_VERSION="$OLD"
code old 0
run update "$h2"
code update 0
expect update "^  ✓ Updated $OLD → [0-9.]* in ~/.exwave/bin$"

# ASCII symbols.
run ascii "$work/home-ascii" EXWAVE_ASCII=1
code ascii 0
expect ascii '^  + Downloaded exwave '
expect ascii '^  + Checksum verified$'
reject ascii '✓'

# The Linux console and non-UTF-8 locales fall back to ASCII; EXWAVE_ASCII=0 forces Unicode.
run console "$work/home-console" TERM=linux
expect console '^  + Checksum verified$'
run clocale "$work/home-clocale" LANG=C
expect clocale '^  + Checksum verified$'
run forced "$work/home-forced" LANG=C EXWAVE_ASCII=0
expect forced '^  ✓ Checksum verified$'

# Colour on a terminal, none with NO_COLOR or TERM=dumb.
if command -v script >/dev/null 2>&1; then
  run_tty tty "$work/home-tty"
  expect tty "${esc}\[32m✓"
  run_tty nocolor "$work/home-nocolor" NO_COLOR=1
  reject nocolor "$esc"
  expect nocolor '^  ✓ Checksum verified'
  run_tty dumb "$work/home-dumb" TERM=dumb
  reject dumb "$esc"
else
  echo "skip: no script(1), colour not checked"
fi

# Quiet: nothing on success.
run quiet "$work/home-quiet" EXWAVE_QUIET=1
code quiet 0
[ ! -s "$work/quiet.out" ] && [ ! -s "$work/quiet.err" ] || { echo "FAIL quiet: printed something"; failures=$((failures + 1)); }

# Leave PATH alone.
run nopath "$work/home-nopath" EXWAVE_NO_MODIFY_PATH=1
expect nopath '^  ▲ Left your PATH alone (EXWAVE_NO_MODIFY_PATH=1)$'
expect nopath '^Add ~/.exwave/bin to your PATH: export PATH="\$HOME/.exwave/bin:\$PATH"$'
[ ! -e "$work/home-nopath/.zshrc" ] || { echo "FAIL nopath: .zshrc written"; failures=$((failures + 1)); }

# Already on PATH: no PATH step and no hint.
h3="$work/home-onpath"
run onpath "$h3" PATH="$h3/.exwave/bin:/usr/bin:/bin"
reject onpath 'PATH'
expect onpath '^  exwave login$'

# EXWAVE_INSTALL and a missing release: one error line, also when quiet.
run custom "$work/home-custom" EXWAVE_INSTALL="$work/elsewhere"
expect custom "^  ✓ Installed in $work/elsewhere/bin$"
run missing "$work/home-missing" EXWAVE_VERSION=0.0.1 EXWAVE_QUIET=1
code missing 1
[ ! -s "$work/missing.out" ] || { echo "FAIL missing: stdout not empty"; failures=$((failures + 1)); }
[ "$(wc -l <"$work/missing.err")" = 1 ] || { echo "FAIL missing: not one line"; failures=$((failures + 1)); }
expect missing '^✗ Could not download exwave 0.0.1 for '

if [ "$failures" = 0 ]; then echo "install.sh: all checks passed"; else echo "install.sh: $failures failed"; exit 1; fi
