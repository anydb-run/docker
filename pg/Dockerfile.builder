ARG PG_VERSION=19
FROM rustlang/rust:nightly-trixie AS rust
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install --locked cargo-pgrx --version 0.20.1

FROM postgres:${PG_VERSION}-trixie
ARG PG_VERSION=19
RUN pg_major="${PG_VERSION%%.*}" && \
    apt-get update && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    libclang-dev \
    libssl-dev \
    pkg-config \
    "postgresql-server-dev-${pg_major}" \
    rsync \
    && rm -rf /var/lib/apt/lists/*

ENV CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PGRX_HOME=/root/.pgrx \
    PG_VERSION=${PG_VERSION} \
    PATH="/usr/local/cargo/bin:${PATH}"

COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin
COPY --from=rust /usr/local/rustup /usr/local/rustup

# Initialize pgrx metadata once inside the builder image (not overwritten by cache mounts).
RUN pg_major="${PG_VERSION%%.*}" && \
    cargo pgrx init "--pg${pg_major}" "/usr/lib/postgresql/${pg_major}/bin/pg_config"

COPY --chmod=0755 pg/builder-run.sh /usr/local/bin/pg-docker-build

ENTRYPOINT ["/usr/local/bin/pg-docker-build"]
