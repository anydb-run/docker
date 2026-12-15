#!/usr/bin/env bash
# Run with the exact static archive and dependencies linked into TiKV.
set -euo pipefail
build=${1:-target/$(rustc -vV | awk '/^host:/ {print $2}')/release/build}
lib=("$build"/librocksdb_sys-*/out/build/librocksdb.a)
test "${#lib[@]}" = 1
rocks_build=$(dirname "${lib[0]}")
rocks=$(sed -n 's/^CMAKE_HOME_DIRECTORY:INTERNAL=//p' "$rocks_build/CMakeCache.txt")
test -f "$rocks/include/rocksdb/db.h"
grep -q ROCKSDB_IOURING_PRESENT "$rocks_build/CMakeFiles/rocksdb.dir/flags.make"
# The distroless runtime does not ship a shared liburing.
grep -Fxq 'cargo:rustc-link-lib=static=uring' "$rocks_build/../../output"
uring=$(sed -n 's/^uring_LIBRARIES:FILEPATH=//p' "$rocks_build/CMakeCache.txt")
test "${uring##*/}" = liburing.a
g++ -std=c++17 -I"$rocks/include" /io/smoke.cc cmd/tikv-server/io_uring.cc "${lib[0]}" \
  "$build"/snappy-sys-*/out/build/libsnappy.a "$build"/zstd-sys-*/out/libzstd.a \
  "$build"/lz4-sys-*/out/liblz4.a "$build"/bzip2-sys-*/out/lib/libbz2.a \
  "$build"/libz-sys-*/out/lib/libz.a "$build"/tikv-jemalloc-sys-*/out/lib/libjemalloc.a \
  "$uring" -lpthread -ldl -o /tmp/smoke
/tmp/smoke
ANYDB_TIKV_IO_URING=1 /tmp/smoke
