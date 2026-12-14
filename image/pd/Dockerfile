FROM --platform=$BUILDPLATFORM golang:1.23-bookworm AS build
ARG TARGETARCH
ARG REVISION
ARG VERSION
WORKDIR /src
ADD --checksum=sha256:204d53fb942401ff5cb0b2ec33b834cfc180338e586fd665f7525d5186538a60 https://codeload.github.com/tikv/pd/tar.gz/${REVISION} /tmp/src.tar.gz
RUN tar xzf /tmp/src.tar.gz --strip-components=1 && rm /tmp/src.tar.gz
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    pkg=github.com/tikv/pd/pkg/versioninfo && \
    CGO_ENABLED=0 GOARCH=$TARGETARCH go build -p 4 -mod=readonly -trimpath -tags without_dashboard \
      -ldflags "-s -w -X $pkg.PDReleaseVersion=$VERSION -X $pkg.PDGitHash=$REVISION -X $pkg.PDGitBranch=$VERSION" \
      -o /pd-server ./cmd/pd-server

FROM debian:bookworm-slim
ARG REVISION
ARG VERSION
LABEL org.opencontainers.image.source="https://github.com/tikv/pd" \
      org.opencontainers.image.revision=${REVISION} org.opencontainers.image.version=${VERSION}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY --from=build /pd-server /pd-server
RUN /pd-server --version | grep -F "${REVISION}"
EXPOSE 2379 2380
ENTRYPOINT ["/pd-server"]
