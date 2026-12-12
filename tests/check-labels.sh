#!/usr/bin/env bash
# Downloads the NEPTUN boundaries (tests/leak/fetch-geometry.sh) and checks the oblast
# labels against them. It fails if the boundaries are missing. It needs the network.
# Usage: tests/check-labels.sh
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
"$root/tests/leak/fetch-geometry.sh"
export TZ=UTC LC_ALL=C.UTF-8 GSETTINGS_BACKEND=memory REQUIRE_GEOMETRY=1
gjs -m "$root/tests/unit/test-labels.js"
