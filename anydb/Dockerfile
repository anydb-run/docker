FROM rustlang/rust:nightly-trixie AS builder

ARG TARGETARCH
ARG BAZEL_VERSION=9.4.0

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    patch \
    unzip \
    xz-utils \
    python3 \
    pkg-config \
    libssl-dev \
    clang \
    lld \
    libtinfo6 \
    zlib1g \
    bzip2 \
    file \
    procps \
    findutils \
    binutils \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "${TARGETARCH}" in \
      amd64) bazel_arch=x86_64 ;; \
      arm64) bazel_arch=arm64 ;; \
      *) echo "Unsupported TARGETARCH: ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 \
      -o /usr/local/bin/bazel \
      "https://github.com/bazelbuild/bazel/releases/download/${BAZEL_VERSION}/bazel-${BAZEL_VERSION}-linux-${bazel_arch}"; \
    chmod 0755 /usr/local/bin/bazel

RUN printf '%s\n' \
    'startup --output_user_root=/cache/bazel/root' \
    'common --repository_cache=/cache/bazel/repo' \
    'build --disk_cache=/cache/bazel/disk' \
    'build --compilation_mode=opt' \
    'build --copt=-O3' \
    'build --copt=-g0' \
    'build --strip=always' \
    > /etc/bazel.bazelrc

WORKDIR /src
COPY --from=source rust-toolchain.toml ./
RUN rustup toolchain install --profile minimal --no-self-update

# Copy the full workerd tree so worker_workerd builds and links libanydb_workerd.a.
COPY --from=workerd --exclude=target --exclude=bazel-* --exclude=.git --exclude=.env* . worker/workerd/
COPY --from=source --exclude=.git --exclude=**/.git --exclude=**/target --exclude=**/.env* --exclude=**/node_modules --exclude=**/.codegraph --exclude=worker/workerd --exclude=dist --exclude=docker --exclude=issue --exclude=sh --exclude=skill --exclude=**/.cargo/credentials* . .

ENV CARGO_PROFILE_RELEASE_LTO=thin CARGO_PROFILE_RELEASE_CODEGEN_UNITS=1
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/src/target \
    --mount=type=cache,target=/cache/bazel \
    mkdir -p /cache/bazel/root /cache/bazel/repo /cache/bazel/disk && \
    target=$(rustc -vV | sed -n 's/^host: //p') && \
    RUSTFLAGS="${RUSTFLAGS:+${RUSTFLAGS} }-C link-arg=-fuse-ld=lld -C link-arg=-Wl,--gc-sections -C link-arg=-Wl,--icf=safe -C link-arg=-Wl,--allow-multiple-definition" \
    cargo build --target "$target" --manifest-path app/Cargo.toml --target-dir /src/target -Z build-std=std,panic_abort --release -p anydb_srv --features anydb_srv/worker_workerd -p anydb_cli && \
    mkdir -p /out && \
    install -m 0755 /src/target/"$target"/release/anydbd /out/anydbd && \
    install -m 0755 /src/target/"$target"/release/anydb /out/anydb && \
    strip --strip-all --remove-section=.comment /out/anydbd /out/anydb && \
    ((cd /src/worker/workerd && bazel shutdown) || true)

FROM gcr.io/distroless/cc-debian13:nonroot

ARG VERSION=0.1.0
ARG REVISION=unknown

LABEL org.opencontainers.image.title="anydb" \
      org.opencontainers.image.description="Multi-protocol distributed database powered by symmetric storage and hio" \
      org.opencontainers.image.source="https://github.com/anydb-run/anydb" \
      org.opencontainers.image.url="https://anydb.run" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}" \
      org.opencontainers.image.licenses="MulanPSL-2.0"

COPY --from=builder --chmod=0755 /out/anydbd /usr/local/bin/anydbd
COPY --from=builder --chmod=0755 /out/anydb /usr/local/bin/anydb
WORKDIR /etc/anydb
# Bake only the multi-file role configs; legacy single-file templates stay out.
COPY --from=source --chmod=0644 \
    docker/anydb/conf/node.nt \
    docker/anydb/conf/obj.nt \
    docker/anydb/conf/pg.nt \
    /etc/anydb/
COPY --chmod=0644 anydb/s3.nt /etc/anydb/

EXPOSE 5432 9000 9187 9200/udp 9201/udp 9202/udp

USER nonroot:nonroot
WORKDIR /var/lib/anydb

ENTRYPOINT ["/usr/local/bin/anydbd"]
CMD ["--conf-dir", "/etc/anydb"]
