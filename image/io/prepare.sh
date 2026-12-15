#!/usr/bin/env bash
# Run only inside the isolated build stage. Never patch Cargo's shared checkout.
set -euo pipefail
cd /src
patch_dir=$(dirname "$(realpath "$0")")
# Drop the lockfile override once the pinned TiKV release includes tikv/tikv#20490.
old=de6be1bf30e58e945f141f3cf1b3b4c2ca91d238
rev=61bf319a44ae7e7eb8d0af32106367cfb48ffe24
source_url=git+https://github.com/tikv/rust-rocksdb.git
if grep -Fq "$source_url#$old" Cargo.lock; then
  test "$(grep -Fxc "source = \"$source_url#$old\"" Cargo.lock)" = 3
  sed -i "s/$old/$rev/g" Cargo.lock
fi
test "$(grep -Fxc "source = \"$source_url#$rev\"" Cargo.lock)" = 3
cargo fetch --locked --target "$(rustc -vV | awk '/^host:/ {print $2}')"
source_li=("${CARGO_HOME}/git/checkouts/"rust-rocksdb-*/"${rev:0:7}")
test "${#source_li[@]}" = 1
source_dir=${source_li[0]}
test "$(git -C "$source_dir" rev-parse HEAD)" = "$rev"
test "$(git -C "$source_dir/librocksdb_sys/rocksdb" rev-parse HEAD)" = 37ab6137347bb125d17723a180fde4d1e1e0c3d4
test "$(git -C "$source_dir/librocksdb_sys/libtitan_sys/titan" rev-parse HEAD)" = b21afb5d7a50f960fbf47a19c103ebc6c43636a3
mkdir /opt/rocksdb
tar -C "$source_dir" --exclude=.git -cf - . | tar -C /opt/rocksdb -xf -
patch --batch --fuzz=0 -p1 <"$patch_dir/tikv.patch"
patch --batch --fuzz=0 -d /opt/rocksdb/librocksdb_sys/rocksdb -p1 <"$patch_dir/rocksdb.patch"
cp "$patch_dir/anydb_io.h" /opt/rocksdb/librocksdb_sys/rocksdb/env/
# Change only the origins of the three crates in this pinned Git checkout.
mkdir -p .cargo
cat >>.cargo/config.toml <<'TOML'
[patch."https://github.com/tikv/rust-rocksdb.git"]
rocksdb = { path = "/opt/rocksdb" }
TOML
sed -i "/$rev/d" Cargo.lock
