#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Detect host native platform so local builds never fall back to QEMU emulation.
case "$(uname -m)" in
  x86_64|amd64) native_platform=linux/amd64 ;;
  aarch64|arm64) native_platform=linux/arm64 ;;
  *) echo "Unsupported host arch: $(uname -m)" >&2; exit 2 ;;
esac

# Keep local builds distinct from the published tags used as binary inputs.
arg_li=(-f compose.yaml)
skip_build=false
push=true
target_li=()
for arg in "$@"; do
  case "$arg" in
    --skip-build) skip_build=true ;;
    --no-push) push=false ;;
    pd|tikv|tidb) target_li+=("$arg") ;;
    *) arg_li+=("$arg") ;;
  esac
done

if "$push"; then
  arg_li+=(--set '*.platform=linux/amd64,linux/arm64')
else
  arg_li+=(--set "*.platform=$native_platform")
fi

if (( ${#target_li[@]} == 0 )); then
  target_li=(pd tikv)
  if ! "$skip_build"; then target_li+=(tidb); fi
fi
for name in "${target_li[@]}"; do
  if "$skip_build"; then
    if [[ $name == tidb ]]; then
      echo 'TiDB requires a source build' >&2
      exit 1
    fi
    image=$(docker compose -f compose.yaml config --images "$name")
    arg_li+=(--set "$name.contexts.$name-build=docker-image://$image")
  fi
  if ! "$push"; then
    arg_li+=(--set "$name.tags=anydb/$name:local")
  elif [[ $name == pd || $name == tikv ]]; then
    # Publish both tags from the same multi-platform index.
    arg_li+=(--set "$name.tags+=anydb/$name:latest")
  fi
done
if "$push"; then
  arg_li+=(--push)
else
  # Bake appends --load to any other exporters, including registry pushes.
  for arg in "${arg_li[@]}"; do
    case "$arg" in
      --push|--push=*|*.output=*|*.output+=*|*.push=*)
        echo 'Cannot combine --no-push with a Buildx output override' >&2
        exit 1
        ;;
    esac
  done
  arg_li+=(--load)
fi
exec docker buildx bake "${arg_li[@]}" "${target_li[@]}"
