#!/usr/bin/env bash
# Run with the exact static archive and dependencies linked into TiKV.
set -euo pipefail
build=${1:-target/$(rustc -vV | awk '/^host:/ {print $2}')/release/build}
rocks=/opt/rocksdb/librocksdb_sys/rocksdb
lib=("$build"/librocksdb_sys-*/out/build/librocksdb.a)
test "${#lib[@]}" = 1
grep -q ROCKSDB_IOURING_PRESENT "$(dirname "${lib[0]}")/CMakeFiles/rocksdb.dir/flags.make"
g++ -std=c++17 -I"$rocks/include" /io/smoke.cc "${lib[0]}" \
  "$build"/snappy-sys-*/out/build/libsnappy.a "$build"/zstd-sys-*/out/libzstd.a \
  "$build"/lz4-sys-*/out/liblz4.a "$build"/bzip2-sys-*/out/lib/libbz2.a \
  "$build"/libz-sys-*/out/lib/libz.a "$build"/tikv-jemalloc-sys-*/out/lib/libjemalloc.a \
  -luring -lpthread -ldl -o /tmp/smoke
/tmp/smoke
ANYDB_TIKV_IO_URING=1 /tmp/smoke
