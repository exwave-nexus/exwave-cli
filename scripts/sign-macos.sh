#!/usr/bin/env bash
# Signs the macOS binaries, on a Mac, and updates SHA256SUMS:
#
#   bash scripts/sign-macos.sh dist-bin
#
# The signatures Bun leaves on them do not verify. On Intel, macOS then never lets the
# binary read back the login it stored in the keychain. These are ad-hoc signatures: they
# name no developer, so Gatekeeper still blocks browser downloads.
set -euo pipefail
cd "$1"
for bin in exwave-darwin-x64 exwave-darwin-arm64; do
  codesign --force --sign - "$bin"
  codesign --verify --strict "$bin"
done
shasum -a 256 $(awk '{ print $2 }' SHA256SUMS) >SHA256SUMS.new
mv SHA256SUMS.new SHA256SUMS
