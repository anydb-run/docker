FROM --platform=$BUILDPLATFORM golang:1.27.3 AS pd-build
ARG TARGETARCH
ARG REVISION
ARG VERSION
WORKDIR /src
ADD --checksum=sha256:2b1fea4039f5b27b3ecb1125a7a04d64f43d3b43a5447f07d7f898bc71725ecc https://codeload.github.com/tikv/pd/tar.gz/${REVISION} /tmp/src.tar.gz
RUN tar xzf /tmp/src.tar.gz --strip-components=1 && rm /tmp/src.tar.gz
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    pkg=github.com/tikv/pd/pkg/versioninfo && \
    CGO_ENABLED=0 GOARCH=$TARGETARCH go build -p 4 -mod=readonly -trimpath -tags without_dashboard,nextgen \
      -ldflags "-s -w -X $pkg.PDReleaseVersion=$VERSION-master-${REVISION} -X $pkg.PDGitHash=$REVISION -X $pkg.PDGitBranch=master" \
      -o /pd-server ./cmd/pd-server

FROM rust:1.85-bookworm AS tikv-build
ARG REVISION
ARG VERSION
ARG JOBS=4
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends \
    clang cmake libclang-dev liburing-dev patch protobuf-compiler python3 && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:d505be152abfafac4afd2f1dfbe1c3b461fac26e7743712e659e5209eed57ccc https://codeload.github.com/tikv/tikv/tar.gz/${REVISION} /tmp/src.tar.gz
RUN tar xzf /tmp/src.tar.gz --strip-components=1 && rm /tmp/src.tar.gz && \
    rustup toolchain install "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)" --profile minimal --component rust-src && \
    rustup override set "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)"
ENV TIKV_BUILD_GIT_HASH=${REVISION} TIKV_BUILD_GIT_TAG=${VERSION}-master-${REVISION} TIKV_BUILD_GIT_BRANCH=master \
    CARGO_BUILD_JOBS=${JOBS} CARGO_NET_GIT_FETCH_WITH_CLI=true CARGO_PROFILE_RELEASE_DEBUG=0

ARG TARGETARCH
COPY io/*.patch io/anydb_io.h io/smoke.cc io/prepare.sh io/native.sh /io/
RUN --mount=type=cache,id=tikv-registry-${TARGETARCH},target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=tikv-git-${TARGETARCH},target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=tikv-io-${TARGETARCH},target=/src/target,sharing=locked \
    cargo fetch --locked --target "$(rustc -vV | awk '/^host:/ {print $2}')" && \
    bash /io/prepare.sh && cp Cargo.lock /tmp/Cargo.lock && \
    if [ "$TARGETARCH" = arm64 ]; then export ROCKSDB_SYS_SSE=0; fi && \
    export RUSTFLAGS="-L native=$(dirname "$(cc -print-file-name=liburing.a)")" && \
    ROCKSDB_SYS_STATIC=1 make release && cmp Cargo.lock /tmp/Cargo.lock && \
    bash /io/native.sh && \
    strip -o /tikv-server target/release/tikv-server

# Keep the existing exec-form HTTP health checks usable across releases.
FROM gcr.io/distroless/cc-debian13:nonroot AS base
FROM debian:trixie-slim AS tool
RUN --mount=from=base,target=/base \
    apt-get update && apt-get install -y --no-install-recommends curl && \
    mkdir -p /out/usr/bin && cp /usr/bin/curl /out/usr/bin/ && \
    ldd /usr/bin/curl > /tmp/deps && \
    for lib in $(awk '$3 ~ /^\// {print $3}' /tmp/deps); do \
      lib=/usr/lib/${lib##*/lib/}; \
      test -e /base"$lib" || cp -L --parents "$lib" /out || exit 1; \
    done

# Validate on the target architecture before dropping the shell.
FROM tool AS pd-check
ARG REVISION
COPY --from=pd-build /pd-server /pd-server
RUN version="$(/pd-server --version)" && \
    echo "$version" | grep -E "^Git Commit Hash:[[:space:]]+${REVISION}$" && \
    echo "$version" | grep -E "^Kernel Type:[[:space:]]+Next Generation$"

FROM tool AS tikv-check
ARG REVISION
COPY --from=tikv-build /tikv-server /tikv-server
# The unpatched and patched binaries share an upstream commit.
RUN version="$(/tikv-server --version)" && \
    echo "$version" | grep -E "^Git Commit Hash:[[:space:]]+${REVISION}$" && \
    echo "$version" | grep -E "^Profile:[[:space:]]+release$" && \
    grep -aqF 'ANYDB_TIKV_SCAN_READAHEAD' /tikv-server && \
    grep -aqF 'ANYDB_TIKV_IO_URING' /tikv-server

FROM base AS runtime
COPY --from=tool /out/ /
USER nonroot:nonroot
RUN ["curl", "--version"]

FROM runtime AS pd
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/tikv/pd" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=master-${REVISION}-nextgen
COPY --from=pd-check --chmod=0755 /pd-server /pd-server
WORKDIR /pd-data
RUN ["/pd-server", "--version"]
EXPOSE 2379 2380
ENTRYPOINT ["/pd-server"]

FROM runtime AS tikv
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/tikv/tikv" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=master-${REVISION}-io1
COPY --from=tikv-check --chmod=0755 /tikv-server /tikv-server
WORKDIR /tikv-data
RUN ["/tikv-server", "--version"]
EXPOSE 20160 20180
ENTRYPOINT ["/tikv-server"]
