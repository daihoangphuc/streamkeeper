# Multi-stage:
#   1. Build Vite SPA + precompress (.br / .zst / .gz) at build time
#   2. Compile HTTP-only Cloudflare Pingora gateway (`gateway/`) in Rust
#   3. Package ultra-lean Alpine image (~20-25 MB), zero Go / zero OpenSSL CVEs
FROM node:22-alpine AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci
COPY frontend/ ./
# Bundler chay tren GitHub runner (khong phai VPS) nen 2GB heap la an toan.
ENV NODE_OPTIONS=--max-old-space-size=2048
RUN npm run build && rm -f /app/dist/_headers
RUN apk add --no-cache gzip brotli zstd findutils && \
    set -eux; \
    find /app/dist -type f \
        \( -name '*.html' -o -name '*.js' -o -name '*.mjs' -o -name '*.css' \
           -o -name '*.svg' -o -name '*.json' -o -name '*.txt' -o -name '*.map' \) \
        -size +1024c | xargs -P "$(nproc)" -I {} sh -c ' \
            gzip -9 -k -f "$1"; \
            brotli -q 9 -k -f "$1"; \
            zstd -15 -q -f --keep "$1" \
        ' _ {} && \
    echo "precompressed: $(find /app/dist -name '*.br' | wc -l) br / $(find /app/dist -name '*.zst' | wc -l) zst / $(find /app/dist -name '*.gz' | wc -l) gz"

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
RUN apk upgrade --no-cache && \
    apk add --no-cache ca-certificates libgcc wget && \
    addgroup -g 10001 -S appgroup && \
    adduser -u 10001 -S -G appgroup -h /app appuser
COPY --from=gateway-builder /app/gateway/target/release/streamkeeper-gateway /usr/local/bin/streamkeeper-gateway
COPY --from=build /app/dist /srv
RUN rm -f /srv/_headers && \
    chown -R 10001:10001 /srv && \
    /usr/local/bin/streamkeeper-gateway --version
USER 10001:10001
EXPOSE 80
CMD ["/usr/local/bin/streamkeeper-gateway"]
