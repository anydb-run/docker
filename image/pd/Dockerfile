FROM --platform=$BUILDPLATFORM golang:1.27.3 AS build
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

FROM debian:bookworm-slim
ARG REVISION
LABEL org.opencontainers.image.source="https://github.com/tikv/pd" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=master-${REVISION}-nextgen
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /pd-server /pd-server
RUN version="$(/pd-server --version)" && \
    echo "$version" | grep -E "^Git Commit Hash:[[:space:]]+${REVISION}$" && \
    echo "$version" | grep -E "^Kernel Type:[[:space:]]+Next Generation$"
EXPOSE 2379 2380
ENTRYPOINT ["/pd-server"]
