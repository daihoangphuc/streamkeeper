# Multi-stage:
#   1. Compile HTTP-only Cloudflare Pingora gateway (`gateway/`) in Rust
#   2. Package ultra-lean Alpine image (~20 MB) for API + media reverse proxy
#   Note: Frontend SPA is deployed separately to Cloudflare Workers.
FROM rust:1.95-alpine3.23 AS gateway-builder
WORKDIR /app/gateway
RUN apk add --no-cache build-base cmake musl-dev perl pkgconfig
COPY gateway/Cargo.toml gateway/Cargo.lock ./
# Dummy build to cache Pingora dependency compilation across source-only edits
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    mkdir -p src && \
    echo 'pub fn _stub() {}' > src/lib.rs && \
    echo 'fn main() {}' > src/main.rs && \
    cargo build --release --locked && \
    rm -rf src \
           target/release/streamkeeper-gateway \
           target/release/deps/*streamkeeper_gateway* \
           target/release/.fingerprint/streamkeeper-gateway-*
COPY gateway/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    touch src/lib.rs src/main.rs && \
    cargo build --release --locked

FROM alpine:3.23
ARG OS_SECURITY_EPOCH=default
# Refresh OS security patches daily in CI (OS_SECURITY_EPOCH=YYYY-MM-DD) so GHA
# build cache never freezes stale Alpine libraries (e.g. libcrypto3/libssl3)
# against newer Trivy vulnerability databases while keeping gateway-builder cached.
RUN : "${OS_SECURITY_EPOCH}" && \
    apk upgrade --no-cache --available && \
    apk add --no-cache ca-certificates libgcc wget && \
    addgroup -g 10001 -S appgroup && \
    adduser -u 10001 -S -G appgroup -h /app appuser && \
    mkdir -p /srv && \
    chown -R 10001:10001 /srv
COPY --from=gateway-builder /app/gateway/target/release/streamkeeper-gateway /usr/local/bin/streamkeeper-gateway
RUN /usr/local/bin/streamkeeper-gateway --version
USER 10001:10001
EXPOSE 80
CMD ["/usr/local/bin/streamkeeper-gateway"]
