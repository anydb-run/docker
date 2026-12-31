#!/usr/bin/env bash
set -euo pipefail

pg_version="${PG_VERSION:-19}"
pg_major="${pg_version%%.*}"
pg_config="/usr/lib/postgresql/${pg_major}/bin/pg_config"

mkdir -p \
  /work/src/spi \
  /work/src/type/core \
  /work/src/alg/struct \
  /work/src/alg/hash \
  /work/src/plugin \
  /cache/cargo \
  /cache/target \
  /out

# Keep PGRX_HOME pointing at the builder image's initialized ~/.pgrx.
export CARGO_HOME=/cache/cargo
export CARGO_TARGET_DIR=/cache/target

# Sync only the crates required by anydb_pgext while preserving mtimes for incremental builds.
rsync -a /src-anydb/type/Cargo.toml /work/src/type/Cargo.toml
rsync -a --delete --exclude='target' /src-anydb/type/core/int/ /work/src/type/core/int/
rsync -a --delete --exclude='target' /src-anydb/spi/hash/ /work/src/spi/hash/
rsync -a /src-anydb/alg/struct/Cargo.toml /work/src/alg/struct/Cargo.toml
rsync -a --delete --exclude='target' /src-anydb/alg/struct/vec_dist/ /work/src/alg/struct/vec_dist/
rsync -a /src-anydb/alg/hash/Cargo.toml /work/src/alg/hash/Cargo.toml
rsync -a --delete --exclude='target' /src-anydb/alg/hash/byte_hex/ /work/src/alg/hash/byte_hex/
rsync -a --delete --exclude='target' /src-anydb/alg/hash/crypto_base/ /work/src/alg/hash/crypto_base/
rsync -a --delete --exclude='target' /src-anydb/plugin/pgext/ /work/src/plugin/pgext/

rm -rf /out/*
cd /work/src/plugin/pgext
cargo pgrx package --pg-config "${pg_config}" --out-dir /out
# Preserve exported PostgreSQL extension symbols while stripping debug info.
find /out -type f -name '*.so' -exec strip --strip-unneeded {} +
