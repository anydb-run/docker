#!/usr/bin/env bash
# Exercise a private copy of the single-node deployment. No published ports.
set -euo pipefail
cd "$(dirname "$0")/../.."
image=${TIKV_TEST_IMAGE:-anydb/tikv:io-local}
case ${TIKV_TEST_PLATFORM:-} in
  linux/amd64|linux/arm64) ;;
  "") TIKV_TEST_PLATFORM="linux/$(docker version -f '{{.Server.Arch}}')" ;;
  *) exit 2 ;;
esac
export TIKV_TEST_PLATFORM
export ANYDB_TIKV_IO_URING=${ANYDB_TIKV_IO_URING:-1}
export ANYDB_TIKV_SCAN_READAHEAD=${ANYDB_TIKV_SCAN_READAHEAD:-1}
case "$ANYDB_TIKV_IO_URING$ANYDB_TIKV_SCAN_READAHEAD" in
  00|01|10|11) ;;
  *) exit 2 ;;
esac
case "${REQUIRE_IO_URING:-0}:$ANYDB_TIKV_IO_URING" in
  0:*|1:1) ;;
  *) echo 'REQUIRE_IO_URING must be 0 or 1 and requires the probe when set' >&2; exit 2 ;;
esac
docker image inspect --platform "$TIKV_TEST_PLATFORM" "$image" >/dev/null
work=$(mktemp -d /tmp/anydb-io-test.XXXXXXXX)
project=$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr . -)
compose() {
  docker compose -p "$project" -f "$work/docker-compose.yml" "$@"
}
cleanup() {
  if [[ $1 != 0 ]]; then compose logs --tail 12 >&2 || true; fi
  compose down -v
  rm -rf -- "$work"
}
trap 'cleanup $?' EXIT
mkdir -p "$work"/{image,conf,seccomp,data/pd,data/tikv}
cp seccomp/tikv.json "$work/seccomp/"
cp conf/{pd.toml,anydb.nt} "$work/conf/"
cp image/release.yaml "$work/image/"
# Drop fixed container names and host ports so this can run alongside a live deployment.
awk '
  /^    container_name:/ {next}
  /^    ports:/ {ports=1; next}
  ports && /^      / {next}
  {ports=0; print}
  /^  tikv:$/ {
    print "    image: ${TIKV_TEST_IMAGE:?}"
    print "    platform: ${TIKV_TEST_PLATFORM:?}"
    print "    pull_policy: never"
  }
' docker-compose.yml >"$work/docker-compose.yml"
STORAGE_USER="$(id -u):$(id -g)"
export TIKV_TEST_IMAGE="$image" STORAGE_USER
export ANYDB_IMAGE=anydb/anydb:latest
case ${DIRECT_IO:-false} in
  true|false) ;;
  *) exit 2 ;;
esac
export ANYDB_VALKEY_PASSWORD=probe ANYDB_POSTGRESQL_PASSWORD=probe
unset COMPOSE_FILE COMPOSE_PROJECT_NAME
# Force several flushes without altering the deployment's memory budget.
awk '
  /^\[rocksdb.defaultcf\]/ {
    print "[rocksdb]"
    print "use-direct-io-for-flush-and-compaction = " direct
    print $0
    print "write-buffer-size = \"1MiB\""
    next
  }
  {print}
' direct="${DIRECT_IO:-false}" conf/tikv.toml >"$work/conf/tikv.toml"
compose config -q
compose up -d --wait --wait-timeout 180
compose exec -T tikv curl -fsS http://127.0.0.1:20180/config |
  python3 -I -c 'import json,sys
c=json.load(sys.stdin)
assert c["storage"]["engine"]=="raft-kv2" and c["storage"]["enable-ttl"]
assert c["rocksdb"]["use-direct-io-for-flush-and-compaction"] == (sys.argv[1]=="true")
assert not c["rocksdb"]["titan"]["enabled"]' "${DIRECT_IO:-false}"
check_value() {
  docker run --rm --network "container:$(compose ps -q anydb)" -e VALKEYCLI_AUTH=probe \
    valkey/valkey:9-alpine sh -ec '
    set -o pipefail
    vk() { valkey-cli --raw "$@"; }
    if [ "$0" = write ]; then
      for i in $(seq 1 64); do
        dd if=/dev/urandom of=/tmp/v bs=65536 count=1 2>/dev/null
        test "$(vk SET hash:$i "$(sha256sum /tmp/v | cut -d " " -f1)")" = OK
        test "$(vk -x SET large:$i </tmp/v)" = OK
      done
      test "$(vk SET short abc)" = OK
      test "$(vk SET expiring xyz EX 1)" = OK
    fi
    test "$(vk GET short)" = abc
    if [ "$0" = read ]; then test "$(vk EXISTS expiring)" = 0; fi
    vk --scan --pattern "large:*" | sort -u > /tmp/keys
    test "$(wc -l </tmp/keys)" -eq 64
    for i in $(seq 1 64); do
      hash=$(vk GET hash:$i)
      test -n "$hash"
      test "$(vk -D "" GET large:$i | sha256sum | cut -d " " -f1)" = "$hash"
    done
  ' "$1"
}
check_value write
# Check the real tablet options, not only the parsed TOML.
python3 -I - "$work/data/tikv/tablets" "${DIRECT_IO:-false}" <<'PY'
from pathlib import Path
import sys, time
root=Path(sys.argv[1])
for _ in range(30):
    if any(root.glob('*/*.sst')):
        break
    time.sleep(1)
else:
    sys.exit("Missing flushed SST files")
for tablet in {sst.parent for sst in root.glob("*/*.sst")}:
    opts=sorted(tablet.glob("OPTIONS-*"))
    assert opts and not any(tablet.glob("*.blob")), tablet
    s=opts[-1].read_text()
    assert "use_direct_io_for_flush_and_compaction="+sys.argv[2] in s, tablet
    for cf in ("default", "write", "lock"):
        section=s.split('[CFOptions "'+cf+'"]',1)[1].split('[',1)[0]
        assert 'enable_blob_files=false' in section, (tablet, cf)
PY
compose stop anydb tikv
compose up -d --wait --wait-timeout 180
check_value read
compose exec -T anydb /usr/local/bin/anydb --pd http://pd:2379 --host 127.0.0.1 --port 5432 doctor
compose logs tikv > "$work/tikv.log"
if [[ $ANYDB_TIKV_IO_URING == 1 ]]; then
  grep -E 'TiKV io_uring probe: (enabled|synchronous fallback)' "$work/tikv.log"
  if [[ ${REQUIRE_IO_URING:-0} == 1 ]]; then
    # The same container must probe successfully before and after restart.
    if [[ $(grep -c 'TiKV io_uring probe: enabled (rc=0)' "$work/tikv.log") != 2 ]] ||
       grep -q 'TiKV io_uring probe: synchronous fallback' "$work/tikv.log"; then
      echo 'Expected io_uring on both TiKV starts' >&2
      exit 1
    fi
  fi
elif grep -q 'TiKV io_uring probe:' "$work/tikv.log"; then
  echo 'Unexpected io_uring probe while disabled' >&2
  exit 1
fi
echo 'PASS: SST flush, binary values, TTL and restart'
