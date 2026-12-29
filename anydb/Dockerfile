FROM rustlang/rust:nightly-trixie AS builder

WORKDIR /src
COPY --from=source rust-toolchain.toml ./
RUN rustup toolchain install --profile minimal --no-self-update

# Cargo resolves the optional workerd path even for the default server.
COPY --from=workerd --exclude=target --exclude=.git --exclude=.env* . worker/workerd/anydb/rs/
COPY --from=source --exclude=i18n --exclude=.git --exclude=**/.git --exclude=**/target --exclude=**/.env* --exclude=**/node_modules --exclude=**/.codegraph --exclude=worker/workerd --exclude=dist --exclude=docker --exclude=issue --exclude=sh --exclude=skill --exclude=**/.cargo/credentials* . .

ENV CARGO_PROFILE_RELEASE_LTO=thin CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16
# Keep compiled artifacts scoped to the source layer.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    target=$(rustc -vV | sed -n 's/^host: //p') && \
    cargo build --target "$target" --manifest-path app/Cargo.toml --target-dir /src/target --locked -Z build-std=std,panic_abort --release -p anydb_srv -p anydb_cli && \
    mkdir -p /out && \
    cp /src/target/"$target"/release/anydbd /out/anydbd && \
    cp /src/target/"$target"/release/anydb /out/anydb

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
