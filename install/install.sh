#!/bin/sh
# Installs the exwave command line on macOS and Linux:
#
#   curl -fsSL https://exwave.net/install.sh | sh
#
# It downloads the binary for this OS and CPU from the GitHub release, checks it against the
# release's SHA256SUMS, and puts it in ~/.exwave/bin (adding that folder to your PATH).
# Run it again to update.
#
# Settings, as environment variables:
#   EXWAVE_VERSION=0.5.0        install that release instead of the latest
#   EXWAVE_INSTALL=/some/dir    install into /some/dir/bin instead of ~/.exwave/bin
#   EXWAVE_NO_MODIFY_PATH=1     do not touch your shell profile
#   EXWAVE_QUIET=1              print nothing but errors
#   EXWAVE_ASCII=1              plain ASCII symbols (EXWAVE_ASCII=0 forces Unicode)
#   NO_COLOR=1                  no colours
set -eu

REPO="exwave-nexus/exwave-cli"

# ---- Output -------------------------------------------------------------------------------

quiet=0
[ "${EXWAVE_QUIET:-}" = 1 ] && quiet=1

# Unicode symbols only where they render: a UTF-8 locale, and not the Linux text console.
unicode=0
case "${EXWAVE_ASCII:-}" in
  1) unicode=0 ;;
  0) unicode=1 ;;
  *)
    locale="${LC_ALL:-${LC_CTYPE:-${LANG:-}}}"
    case "$locale" in
      *[Uu][Tt][Ff]-8* | *[Uu][Tt][Ff]8*) [ "${TERM:-}" = linux ] || unicode=1 ;;
    esac
    ;;
esac
if [ "$unicode" = 1 ]; then
  s_ok="✓" s_err="✗" s_warn="▲" s_arrow="→"
else
  s_ok="+" s_err="x" s_warn="!" s_arrow="->"
fi

# Colour only on a terminal, and never with NO_COLOR or TERM=dumb.
color_on() {
  [ -t "$1" ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != dumb ]
}
esc="$(printf '\033')"
if color_on 1; then
  c_bold="${esc}[1m" c_dim="${esc}[2m" c_green="${esc}[32m" c_yellow="${esc}[33m" c_reset="${esc}[0m"
else
  c_bold="" c_dim="" c_green="" c_yellow="" c_reset=""
fi
if color_on 2; then
  e_red="${esc}[31m" e_reset="${esc}[0m"
else
  e_red="" e_reset=""
fi

say() { [ "$quiet" = 1 ] || printf '%s\n' "$*"; }
ok() { say "  ${c_green}${s_ok}${c_reset} $*"; }
warn() { say "  ${c_yellow}${s_warn}${c_reset} $*"; }
fail() {
  printf '%s\n' "${e_red}${s_err}${e_reset} $*" >&2
  exit 1
}

# ~/... for paths under $HOME, so the output stays short.
# shellcheck disable=SC2088 # a literal ~, for display only
pretty() {
  case "$1" in
    "$HOME") printf '~' ;;
    "$HOME"/*) printf '~/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}

# ---- Helpers ------------------------------------------------------------------------------

download() {
  if command -v curl >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$2" "$1" 2>/dev/null
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "Install curl or wget, then run this again."
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | cut -d' ' -f1
  else fail "Install sha256sum, shasum or openssl to check the download, then run this again."
  fi
}

# ---- Platform -----------------------------------------------------------------------------

say "${c_bold}exwave installer${c_reset}"
say ""

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*) fail "On Windows, run this in PowerShell instead: irm https://exwave.net/install.ps1 | iex" ;;
  *) fail "No exwave binary for $(uname -s). Install it with npm instead: npm install -g exwave" ;;
esac

case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) fail "No exwave binary for $(uname -m). Install it with npm instead: npm install -g exwave" ;;
esac

# A Terminal running under Rosetta reports x86_64 on an Apple Silicon Mac: use the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi

# The Linux binaries need glibc. Alpine and other musl systems can use npm.
if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
  fail "This Linux uses musl libc, which the exwave binary does not support yet. Install it with npm instead: npm install -g exwave"
fi

case "$os-$arch" in
  darwin-arm64) platform="macOS (Apple Silicon)" ;;
  darwin-x64) platform="macOS (Intel)" ;;
  *) platform="Linux ($arch)" ;;
esac

# ---- Download and check -------------------------------------------------------------------

asset="exwave-$os-$arch"
if [ -n "${EXWAVE_VERSION:-}" ]; then
  base="https://github.com/$REPO/releases/download/v${EXWAVE_VERSION#v}"
  wanted="exwave ${EXWAVE_VERSION#v}"
else
  base="https://github.com/$REPO/releases/latest/download"
  wanted="the latest exwave"
fi

install_dir="${EXWAVE_INSTALL:-$HOME/.exwave}"
bin_dir="$install_dir/bin"
target="$bin_dir/exwave"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

download "$base/$asset" "$tmp/$asset" ||
  fail "Could not download $wanted for $platform. Check the version and your connection, then run this again."
download "$base/SHA256SUMS" "$tmp/SHA256SUMS" ||
  fail "Could not download the checksums for $wanted. Check your connection, then run this again."

expected="$(awk -v f="$asset" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
[ -n "$expected" ] ||
  fail "The release has no checksum for $asset, so nothing was installed. Report it at https://github.com/$REPO/issues"
actual="$(sha256 "$tmp/$asset")"
[ "$expected" = "$actual" ] ||
  fail "The download does not match its checksum, so nothing was installed. Run this again."

chmod +x "$tmp/$asset"
new_version="$("$tmp/$asset" --version 2>/dev/null)" ||
  fail "The downloaded exwave does not run on this machine. Install it with npm instead: npm install -g exwave"

ok "Downloaded exwave $new_version for $platform"
ok "Checksum verified"

# ---- Install ------------------------------------------------------------------------------

old_version=""
if [ -x "$target" ]; then
  old_version="$("$target" --version 2>/dev/null || true)"
fi

if [ -n "$old_version" ] && [ "$old_version" = "$new_version" ]; then
  ok "Already up to date in $(pretty "$bin_dir")"
else
  mkdir -p "$bin_dir" 2>/dev/null ||
    fail "Could not create $(pretty "$bin_dir"). Set EXWAVE_INSTALL to a folder you can write to."
  mv -f "$tmp/$asset" "$target" 2>/dev/null ||
    fail "Could not write $(pretty "$target"). Close any running exwave, then run this again."
  if [ -n "$old_version" ]; then
    ok "Updated $old_version $s_arrow $new_version in $(pretty "$bin_dir")"
  else
    ok "Installed in $(pretty "$bin_dir")"
  fi
fi

# ---- PATH ---------------------------------------------------------------------------------

# Written as $HOME/... when it can be, so the profile line survives a renamed home folder.
case "$bin_dir" in
  "$HOME"/*) shell_dir="\$HOME/${bin_dir#"$HOME"/}" ;;
  *) shell_dir="$bin_dir" ;;
esac
line="export PATH=\"$shell_dir:\$PATH\""
hint=""
case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *)
    if [ "${EXWAVE_NO_MODIFY_PATH:-}" = 1 ]; then
      warn "Left your PATH alone (EXWAVE_NO_MODIFY_PATH=1)"
      hint="Add $(pretty "$bin_dir") to your PATH: $line"
    else
      case "$(basename "${SHELL:-sh}")" in
        zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
        bash)
          if [ "$os" = darwin ]; then profile="$HOME/.bash_profile"; else profile="$HOME/.bashrc"; fi ;;
        fish)
          profile="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/exwave.fish"
          line="fish_add_path \"$shell_dir\"" ;;
        *) profile="$HOME/.profile" ;;
      esac
      if [ -f "$profile" ] && { grep -qF "$bin_dir" "$profile" || grep -qF "$shell_dir" "$profile"; }; then
        ok "$(pretty "$bin_dir") is already on your PATH in $(pretty "$profile")"
      else
        { mkdir -p "$(dirname "$profile")" && printf '\n# exwave\n%s\n' "$line" >> "$profile"; } 2>/dev/null ||
          fail "Could not write $(pretty "$profile"). Add this line to your shell profile: $line"
        ok "Added $(pretty "$bin_dir") to PATH in $(pretty "$profile")"
      fi
      hint="Open a new terminal first, or run: $line"
    fi
    ;;
esac

say ""
say "${c_bold}Next:${c_reset}"
say "  exwave login"
say "  exwave init     ${c_dim}in your game folder${c_reset}"
if [ -n "$hint" ]; then
  say ""
  say "$hint"
fi
