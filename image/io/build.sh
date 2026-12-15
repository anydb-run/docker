#!/usr/bin/env bash
# Keep the local build off both the pinned and latest release tags.
set -euo pipefail
cd "$(dirname "$0")/.."
exec docker buildx bake -f compose.yaml \
  --set tikv.tags=anydb/tikv:io-local \
  --load tikv
