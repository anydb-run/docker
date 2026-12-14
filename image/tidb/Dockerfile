FROM golang:1.27.3 AS build
ARG REVISION
ARG VERSION
WORKDIR /src
ADD --checksum=sha256:eb88ad300602091f42b0c62dc00bfddd646aa96ecadd0653fc51406842fc4553 https://codeload.github.com/pingcap/tidb/tar.gz/${REVISION} /tmp/src.tar.gz
RUN tar xzf /tmp/src.tar.gz --strip-components=1 && rm /tmp/src.tar.gz
# Use the Classic kernel for the shared, self-managed benchmark cluster.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    pkg=github.com/pingcap/tidb/pkg && \
    CGO_ENABLED=1 GOMAXPROCS=3 go build -mod=readonly -trimpath -tags codes \
      -ldflags "-s -w -X $pkg/util/versioninfo.TiDBGitHash=$REVISION -X $pkg/util/versioninfo.TiDBGitBranch=master -X $pkg/parser/mysql.TiDBReleaseVersion=$VERSION-master-$REVISION" \
      -o /tidb-server ./cmd/tidb-server

FROM debian:trixie-slim
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/pingcap/tidb" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=master-${REVISION}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates tzdata && rm -rf /var/lib/apt/lists/*
COPY --from=build /tidb-server /tidb-server
RUN /tidb-server -V | grep -E "^Git Commit Hash:[[:space:]]+${REVISION}$"
EXPOSE 4000 10080
ENTRYPOINT ["/tidb-server"]
