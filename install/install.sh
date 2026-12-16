#!/bin/sh
# Installs the exwave command line on macOS and Linux:
#
#   curl -fsSL https://github.com/exwave-nexus/exwave-cli/releases/latest/download/install.sh | sh
#
# It downloads the binary for this OS and CPU from the GitHub release, checks it against the
# release's SHA256SUMS, and puts it in ~/.exwave/bin (adding that folder to your PATH).
# Run it again to update.
#
# Settings, as environment variables:
#   EXWAVE_VERSION=0.5.0        install that release instead of the latest
#   EXWAVE_INSTALL=/some/dir    install into /some/dir/bin instead of ~/.exwave/bin
#   EXWAVE_NO_MODIFY_PATH=1     do not touch your shell profile
set -eu

REPO="exwave-nexus/exwave-cli"

say() { printf '%s\n' "$*"; }
fail() { printf 'exwave install: %s\n' "$*" >&2; exit 1; }

download() {
  if command -v curl >/dev/null 2>&1; then
    curl --proto '=https' --tlsv1.2 -fsSL --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "curl or wget is needed."
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  elif command -v openssl >/dev/null 2>&1; then openssl dgst -sha256 -r "$1" | cut -d' ' -f1
  else fail "sha256sum, shasum or openssl is needed to check the download."
  fi
}

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*) fail "on Windows, run in PowerShell: irm https://github.com/$REPO/releases/latest/download/install.ps1 | iex" ;;
  *) fail "no exwave binary for $(uname -s). Install it with npm instead: npm install -g exwave" ;;
esac

case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) fail "no exwave binary for $(uname -m). Install it with npm instead: npm install -g exwave" ;;
esac

# A Terminal running under Rosetta reports x86_64 on an Apple Silicon Mac: use the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then
  arch=arm64
fi

# The Linux binaries need glibc. Alpine and other musl systems can use npm.
if [ "$os" = linux ] && ldd --version 2>&1 | grep -qi musl; then
  fail "this Linux uses musl libc, which the exwave binary does not support yet. Install it with npm instead: npm install -g exwave"
fi

asset="exwave-$os-$arch"
if [ -n "${EXWAVE_VERSION:-}" ]; then
  base="https://github.com/$REPO/releases/download/v${EXWAVE_VERSION#v}"
else
  base="https://github.com/$REPO/releases/latest/download"
fi

install_dir="${EXWAVE_INSTALL:-$HOME/.exwave}"
bin_dir="$install_dir/bin"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

say "Downloading $asset${EXWAVE_VERSION:+ $EXWAVE_VERSION}..."
download "$base/$asset" "$tmp/$asset" || fail "could not download $base/$asset"
download "$base/SHA256SUMS" "$tmp/SHA256SUMS" || fail "could not download $base/SHA256SUMS"

expected="$(awk -v f="$asset" '$2 == f { print $1 }' "$tmp/SHA256SUMS")"
[ -n "$expected" ] || fail "SHA256SUMS has no line for $asset."
actual="$(sha256 "$tmp/$asset")"
[ "$expected" = "$actual" ] || fail "checksum mismatch for $asset (expected $expected, got $actual). Nothing was installed."

mkdir -p "$bin_dir"
chmod +x "$tmp/$asset"
mv -f "$tmp/$asset" "$bin_dir/exwave"

version="$("$bin_dir/exwave" --version 2>/dev/null)" || fail "the installed binary does not run: $bin_dir/exwave --version"
say "Installed exwave $version to $bin_dir/exwave"

case ":$PATH:" in
  *":$bin_dir:"*) say "Run: exwave --help"; exit 0 ;;
esac

if [ "${EXWAVE_NO_MODIFY_PATH:-}" = 1 ]; then
  say "Add $bin_dir to your PATH to run exwave."
  exit 0
fi

line="export PATH=\"$bin_dir:\$PATH\""
case "$(basename "${SHELL:-sh}")" in
  zsh) profile="${ZDOTDIR:-$HOME}/.zshrc" ;;
  bash)
    if [ "$os" = darwin ]; then profile="$HOME/.bash_profile"; else profile="$HOME/.bashrc"; fi ;;
  fish)
    profile="${XDG_CONFIG_HOME:-$HOME/.config}/fish/conf.d/exwave.fish"
    line="fish_add_path \"$bin_dir\"" ;;
  *) profile="$HOME/.profile" ;;
esac

if [ -f "$profile" ] && grep -qF "$bin_dir" "$profile"; then
  :
else
  mkdir -p "$(dirname "$profile")"
  printf '\n# exwave\n%s\n' "$line" >> "$profile"
  say "Added $bin_dir to your PATH in $profile"
fi
say "Open a new terminal, or run: $line"
say "Then: exwave --help"
