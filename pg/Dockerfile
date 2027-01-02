ARG PG_VERSION=19
FROM rustlang/rust:nightly-trixie AS rust
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    cargo install --locked cargo-pgrx --version 0.20.1

FROM postgres:${PG_VERSION}-trixie AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates libclang-dev libssl-dev pkg-config postgresql-server-dev-19 \
    && rm -rf /var/lib/apt/lists/*
ENV CARGO_HOME=/usr/local/cargo RUSTUP_HOME=/usr/local/rustup \
    PATH="/usr/local/cargo/bin:${PATH}"
COPY --from=rust /usr/local/cargo/bin /usr/local/cargo/bin
COPY --from=rust /usr/local/rustup /usr/local/rustup
WORKDIR /src
COPY --from=source type/Cargo.toml type/
COPY --from=source type/core/int type/core/int
COPY --from=source spi/hash spi/hash
COPY --from=source alg/struct/Cargo.toml alg/struct/
COPY --from=source alg/struct/vec_dist alg/struct/vec_dist
COPY --from=source alg/hash/Cargo.toml alg/hash/
COPY --from=source alg/hash/byte_hex alg/hash/byte_hex
COPY --from=source alg/hash/crypto_base alg/hash/crypto_base
COPY --from=source plugin/pgext plugin/pgext
RUN printf '%s\n' \
    '[workspace]' \
    'resolver = "2"' \
    'members = ["spi/hash"]' \
    'exclude = ["alg", "plugin", "type"]' \
    '' \
    '[workspace.lints.rust]' \
    'unsafe_op_in_unsafe_fn = "deny"' \
    'unused_unsafe = "deny"' \
    '' \
    '[workspace.lints.clippy]' \
    'disallowed_types = "deny"' \
    'disallowed_methods = "deny"' \
    'disallowed_macros = "deny"' \
    'undocumented_unsafe_blocks = "deny"' \
    'allow_attributes = "deny"' \
    'allow_attributes_without_reason = "deny"' \
    'dbg_macro = "deny"' \
    'exit = "deny"' \
    'absolute_paths = "deny"' \
    'ptr_as_ptr = "deny"' \
    'ptr_cast_constness = "deny"' \
    'ref_as_ptr = "deny"' \
    'borrow_as_ptr = "deny"' \
    'as_ptr_cast_mut = "deny"' \
    'cast_ptr_alignment = "deny"' \
    'transmute_ptr_to_ptr = "deny"' \
    'useless_transmute = "deny"' \
    'transmutes_expressible_as_ptr_casts = "deny"' \
    > /src/Cargo.toml
WORKDIR /src/plugin/pgext
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/plugin/pgext/target \
    cargo pgrx init --pg19 "/usr/lib/postgresql/19/bin/pg_config" && \
    cargo pgrx package --pg-config "/usr/lib/postgresql/19/bin/pg_config" --out-dir /out && \
    find /out -type f -name '*.so' -exec strip --strip-unneeded {} +

FROM postgres:${PG_VERSION}-trixie
COPY --from=build /out/ /
COPY pg/initdb/ /docker-entrypoint-initdb.d/
