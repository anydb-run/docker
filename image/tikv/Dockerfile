FROM rust:1.85-bookworm AS build
ARG REVISION
ARG VERSION
ARG JOBS=4
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends \
    clang cmake libclang-dev protobuf-compiler python3 && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:d505be152abfafac4afd2f1dfbe1c3b461fac26e7743712e659e5209eed57ccc https://codeload.github.com/tikv/tikv/tar.gz/${REVISION} /tmp/src.tar.gz
RUN tar xzf /tmp/src.tar.gz --strip-components=1 && rm /tmp/src.tar.gz && \
    rustup toolchain install "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)" --profile minimal --component rust-src && \
    rustup override set "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)"
ENV TIKV_BUILD_GIT_HASH=${REVISION} TIKV_BUILD_GIT_TAG=${VERSION}-master-${REVISION} TIKV_BUILD_GIT_BRANCH=master \
    CARGO_BUILD_JOBS=${JOBS} CARGO_NET_GIT_FETCH_WITH_CLI=true CARGO_PROFILE_RELEASE_DEBUG=0
ARG TARGETARCH
RUN --mount=type=cache,id=tikv-registry-${TARGETARCH},target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=tikv-git-${TARGETARCH},target=/usr/local/cargo/git,sharing=locked \
    --mount=type=cache,id=tikv-${TARGETARCH},target=/src/target,sharing=locked \
    cp Cargo.lock /tmp/Cargo.lock && \
    if [ "$TARGETARCH" = arm64 ]; then export ROCKSDB_SYS_SSE=0; fi && \
    ROCKSDB_SYS_STATIC=1 make release && \
    cmp Cargo.lock /tmp/Cargo.lock && strip -o /tikv-server target/release/tikv-server

FROM debian:bookworm-slim
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/tikv/tikv" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=master-${REVISION}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libstdc++6 libatomic1 && rm -rf /var/lib/apt/lists/*
COPY --from=build /tikv-server /tikv-server
RUN /tikv-server --version | grep -E "^Git Commit Hash:[[:space:]]+${REVISION}$"
EXPOSE 20160 20180
ENTRYPOINT ["/tikv-server"]
