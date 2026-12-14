FROM rust:1.85-bookworm AS build
ARG REVISION
ARG VERSION
ARG JOBS=4
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends \
    clang cmake libclang-dev protobuf-compiler python3 && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:182f8254d6b52258babeb1706ee9395d68b6100f8cc7cde4980f8bc8f2229b70 https://codeload.github.com/tikv/tikv/tar.gz/${REVISION} /tmp/src.tar.gz
RUN tar xzf /tmp/src.tar.gz --strip-components=1 && rm /tmp/src.tar.gz && \
    rustup toolchain install "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)" --profile minimal --component rust-src && \
    rustup override set "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)"
ENV TIKV_BUILD_GIT_HASH=${REVISION} TIKV_BUILD_GIT_TAG=${VERSION} TIKV_BUILD_GIT_BRANCH=${VERSION} \
    CARGO_BUILD_JOBS=${JOBS} CARGO_NET_GIT_FETCH_WITH_CLI=true CARGO_PROFILE_RELEASE_DEBUG=0
ARG TARGETARCH
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target,sharing=locked \
    cp Cargo.lock /tmp/Cargo.lock && \
    if [ "$TARGETARCH" = arm64 ]; then export ROCKSDB_SYS_SSE=0; fi && \
    ROCKSDB_SYS_STATIC=1 make release && \
    cmp Cargo.lock /tmp/Cargo.lock && strip -o /tikv-server target/release/tikv-server

FROM debian:bookworm-slim
ARG REVISION
ARG VERSION
LABEL org.opencontainers.image.source="https://github.com/tikv/tikv" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=${VERSION}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl libstdc++6 libatomic1 && rm -rf /var/lib/apt/lists/*
COPY --from=build /tikv-server /tikv-server
RUN /tikv-server --version | grep -F "${REVISION}"
EXPOSE 20160 20180
ENTRYPOINT ["/tikv-server"]
