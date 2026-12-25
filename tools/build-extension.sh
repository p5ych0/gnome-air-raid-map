#!/usr/bin/env bash
# Builds the package of the GNOME Shell extension.
# Usage: tools/build-extension.sh [folder]
#            writes <uuid>.shell-extension.zip to the folder (default: dist)
#        tools/build-extension.sh --unpacked <folder>
#            writes the files of the package to the folder, without a zip file
set -euo pipefail
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
uuid=gnome-air-raid-map@p5ych0.github.io

# The files that renderer/ and core/ import.
updater=(display.js net.js poll.js store.js version.js writer.js)

copy_files() {
    mkdir -p "$1/updater"
    cp "$repo"/extension/* "$repo/LICENSE" "$1/"
    cp -R "$repo/core" "$repo/renderer" "$1/"
    cp "${updater[@]/#/$repo/updater/}" "$1/updater/"
}

if [ "${1:-}" = --unpacked ]; then
    copy_files "${2:?usage: $0 --unpacked <folder>}"
    exit
fi

out=${1:-$repo/dist}
mkdir -p "$out"
zip=$(cd "$out" && pwd)/$uuid.shell-extension.zip
files=$(mktemp -d)
trap 'rm -rf "$files"' EXIT
copy_files "$files"
# zip adds to a file that exists.
rm -f "$zip"
(cd "$files" && zip -qrX "$zip" .)
echo "$zip"
