# Multi-stage Dockerfile for StreamKeeper Standalone Rust Edge Worker (`edge-worker/`)
# - Pure safe Rust (`#![forbid(unsafe_code)]`) + `rustls` (zero OpenSSL dependency)
# - Bundles static `ffmpeg` + `ffprobe` (`mwader/static-ffmpeg:8.0.1`, amd64 & arm64)
# - Runs as unprivileged UID/GID 10001 on hardened Alpine 3.23 (~35-45 MB total incl. FFmpeg)

# Stage 1: Compile Rust edge worker binary with cached dependency layer
FROM rust:1.95-alpine3.23 AS builder
WORKDIR /app/edge-worker

# Only `build-base` + `musl-dev` required (for `ring` asm/C crypto); zero OpenSSL/cmake.
RUN apk add --no-cache build-base musl-dev

COPY transmuxer/Cargo.toml transmuxer/Cargo.lock /app/transmuxer/
COPY transmuxer/src /app/transmuxer/src
COPY edge-worker/Cargo.toml edge-worker/Cargo.lock ./

# Dummy build to cache third-party crates across source-only edits
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    mkdir -p src && \
    echo 'pub fn _stub() {}' > src/lib.rs && \
    echo 'fn main() {}' > src/main.rs && \
    cargo build --release --locked && \
    rm -rf src \
           target/release/streamkeeper-edge-worker \
           target/release/deps/*streamkeeper_edge_worker* \
           target/release/.fingerprint/streamkeeper-edge-worker-*

COPY edge-worker/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    touch src/lib.rs src/main.rs && \
    cargo build --release --locked

# Stage 2: Pull & strip static FFmpeg + FFprobe (multi-arch: amd64 & arm64)
FROM alpine:3.23 AS ffmpeg-bin
RUN apk add --no-cache binutils
COPY --from=mwader/static-ffmpeg:8.0.1 /ffmpeg /ffprobe /usr/local/bin/
RUN strip /usr/local/bin/ffmpeg /usr/local/bin/ffprobe || true

# Stage 3: Minimal non-root runtime image
FROM alpine:3.23 AS runtime
ARG OS_SECURITY_EPOCH=default

RUN : "${OS_SECURITY_EPOCH}" && \
    apk upgrade --no-cache --available && \
    apk add --no-cache ca-certificates libgcc tini && \
    addgroup -g 10001 -S streamkeeper && \
    adduser -u 10001 -S -G streamkeeper -h /app streamkeeper && \
    mkdir -p /tmp/streamkeeper-edge && \
    chown -R 10001:10001 /tmp/streamkeeper-edge && \
    chmod 0750 /tmp/streamkeeper-edge

COPY --from=ffmpeg-bin /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/bin/
COPY --from=builder /app/edge-worker/target/release/streamkeeper-edge-worker /usr/local/bin/streamkeeper-edge-worker

ENV SCRATCH_DIR=/tmp/streamkeeper-edge \
    RUST_LOG=info

USER 10001:10001
WORKDIR /tmp/streamkeeper-edge

# Verify binary and FFmpeg execute cleanly as unprivileged UID 10001 during build
RUN /usr/local/bin/streamkeeper-edge-worker --version && \
    /usr/local/bin/ffmpeg -version | head -n 1

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/streamkeeper-edge-worker"]
