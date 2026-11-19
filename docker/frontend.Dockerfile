# Multi-stage: build the Vite SPA, then bake it into a Caddy image that also
# reverse-proxies the API. Codegen runs offline from the committed openapi.json.
FROM node:22-alpine AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci
COPY frontend/ ./
# Bundler chay tren GitHub runner (khong phai VPS) nen 2GB heap la an toan.
# Frontend moi (TanStack Router + Radix + Recharts) nang hon ban cu -> 512MB
# du kien OOM khi rolldown minify.
ENV NODE_OPTIONS=--max-old-space-size=2048
# Khong con buoc `generate:api` (orval): frontend moi tu dinh nghia types trong
# src/lib/api-types.ts, khong sinh code tu openapi.json nua.
RUN npm run build

FROM golang:1.26.11-alpine3.23 AS caddy-builder
ARG XCADDY_VERSION=v0.4.5
ARG CADDY_VERSION=v2.11.4
RUN apk add --no-cache git
RUN go install github.com/caddyserver/xcaddy/cmd/xcaddy@${XCADDY_VERSION}
# Build standard Caddy modules with the patched Go toolchain. Keep the Caddy
# release pinned while rebuilding its Go stdlib and modules at current patch.
# Pin patched dependency versions found by Trivy in /usr/bin/caddy (gobinary):
# go-jose 4.1.6, klauspost/compress 1.18.7, x/net 0.62.0, x/text 0.41.0.
# Go stdlib fixes come from the 1.26.11 builder tag above (CVE-2026-97054).
RUN xcaddy build ${CADDY_VERSION} \
    --replace golang.org/x/crypto=golang.org/x/crypto@v0.55.0 \
    --replace golang.org/x/net=golang.org/x/net@v0.62.0 \
    --replace golang.org/x/text=golang.org/x/text@v0.41.0 \
    --replace google.golang.org/grpc=google.golang.org/grpc@v1.83.2 \
    --replace github.com/go-jose/go-jose/v4=github.com/go-jose/go-jose/v4@v4.1.6 \
    --replace github.com/klauspost/compress=github.com/klauspost/compress@v1.18.7 \
    --output /usr/bin/caddy

FROM caddy:2.11.4-alpine
COPY --from=caddy-builder /usr/bin/caddy /usr/bin/caddy
# gzip  -> GNU gzip (busybox gzip khong co -k)
# brotli/zstd -> nen san .br/.zst ngay tai build-time.
# Toi uu: findutils + xargs -P chay da luong (multi-core) tai CI thay vi vong lap don luong.
# Upgrade Alpine base packages so OS-level Trivy findings do not block deploy.
# Go-module findings (if any) are handled by the --replace pins above instead.
RUN apk add --no-cache gzip brotli zstd findutils \
    && apk upgrade --no-cache
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
RUN set -eux; \
    find /srv -type f \
        \( -name '*.html' -o -name '*.js' -o -name '*.mjs' -o -name '*.css' \
           -o -name '*.svg' -o -name '*.json' -o -name '*.txt' -o -name '*.map' \) \
        -size +1024c | xargs -P "$(nproc)" -I {} sh -c ' \
            gzip -9 -k -f "$1"; \
            brotli -q 9 -k -f "$1"; \
            zstd -15 -q -f --keep "$1" \
        ' _ {} && \
    echo "precompressed: $(find /srv -name '*.br' | wc -l) br / $(find /srv -name '*.zst' | wc -l) zst / $(find /srv -name '*.gz' | wc -l) gz"
