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

FROM caddy:2.11.4-alpine
# gzip  -> GNU gzip (busybox gzip khong co -k)
# brotli/zstd -> nen san .br/.zst ngay tai build-time.
# Toi uu: findutils + xargs -P chay da luong (multi-core) tai CI thay vi vong lap don luong.
RUN apk add --no-cache gzip brotli zstd findutils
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
