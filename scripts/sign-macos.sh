#!/usr/bin/env bash
# Signs the Intel macOS binary, on a Mac, and updates SHA256SUMS:
#
#   bash scripts/sign-macos.sh dist-bin
#
# Bun signs the arm64 binary it compiles, but leaves its own signature, no longer valid, on
# the x64 one. macOS then never lets it read back the login it stored in the keychain. This
# is an ad-hoc signature: it names no developer, so Gatekeeper still blocks browser downloads.
set -euo pipefail
cd "$1"
codesign --force --sign - exwave-darwin-x64
codesign --verify --strict exwave-darwin-x64
codesign --verify --strict exwave-darwin-arm64
shasum -a 256 $(awk '{ print $2 }' SHA256SUMS) >SHA256SUMS.new
mv SHA256SUMS.new SHA256SUMS
