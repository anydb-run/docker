#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
docker buildx bake -f compose.yaml \
  --set '*.platform=linux/amd64' --set '*.platform=linux/arm64' \
  --push "$@"
