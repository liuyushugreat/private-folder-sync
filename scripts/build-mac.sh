#!/usr/bin/env bash
# Build macOS packages (dmg + zip, x64 + arm64) on a Mac.
# Usage: bash scripts/build-mac.sh [--universal]
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "macOS packages must be built on macOS (current: $(uname -s))." >&2
  exit 1
fi

npm ci
npm run engine:fetch -- --platform mac
npm run build

if [[ "${1:-}" == "--universal" ]]; then
  npm run pack:mac:universal
else
  npm run pack:mac
fi

echo
echo "Artifacts written to: $(pwd)/release"
ls -lh release/*.dmg release/*.zip 2>/dev/null || true
