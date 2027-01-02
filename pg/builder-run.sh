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

# Provide a minimal root workspace manifest so spi/hash resolves [lints] workspace = true
# without referencing uncopied workspace members, preserving mtime across unchanged builds.
tmp_manifest="$(mktemp)"
cat <<'EOF' > "${tmp_manifest}"
[workspace]
resolver = "2"
members = ["spi/hash"]
exclude = ["alg", "plugin", "type"]

[workspace.lints.rust]
unsafe_op_in_unsafe_fn = "deny"
unused_unsafe = "deny"

[workspace.lints.clippy]
disallowed_types = "deny"
disallowed_methods = "deny"
disallowed_macros = "deny"
undocumented_unsafe_blocks = "deny"
allow_attributes = "deny"
allow_attributes_without_reason = "deny"
dbg_macro = "deny"
exit = "deny"
absolute_paths = "deny"
ptr_as_ptr = "deny"
ptr_cast_constness = "deny"
ref_as_ptr = "deny"
borrow_as_ptr = "deny"
as_ptr_cast_mut = "deny"
cast_ptr_alignment = "deny"
transmute_ptr_to_ptr = "deny"
useless_transmute = "deny"
transmutes_expressible_as_ptr_casts = "deny"
EOF
chmod 0644 "${tmp_manifest}"
if ! cmp -s "${tmp_manifest}" /work/src/Cargo.toml; then
  mv "${tmp_manifest}" /work/src/Cargo.toml
else
  rm -f "${tmp_manifest}"
fi

rm -rf /out/*
cd /work/src/plugin/pgext
cargo pgrx package --pg-config "${pg_config}" --out-dir /out
# Preserve exported PostgreSQL extension symbols while stripping debug info.
find /out -type f -name '*.so' -exec strip --strip-unneeded {} +
