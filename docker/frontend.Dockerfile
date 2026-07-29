# syntax=docker/dockerfile:1
# Multi-stage: build the Vite SPA, then bake it into a Caddy image that also
# reverse-proxies the API. Codegen runs offline from the committed openapi.json.
FROM node:22-alpine AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
# Bundler chay tren GitHub runner (khong phai VPS) nen 2GB heap la an toan.
# Frontend moi (TanStack Router + Radix + Recharts) nang hon ban cu -> 512MB
# du kien OOM khi rolldown minify.
ENV NODE_OPTIONS=--max-old-space-size=2048
# Khong con buoc `generate:api` (orval): frontend moi tu dinh nghia types trong
# src/lib/api-types.ts, khong sinh code tu openapi.json nua.
RUN npm run build

FROM caddy:2
# gzip  -> GNU gzip (busybox gzip khong co -k)
# brotli/zstd -> nen san .br/.zst ngay tai build-time.
# Ly do: Caddyfile khai `precompressed br gzip zstd`, nhung truoc day image chi
# sinh .gz => Caddy phai nen zstd/br LAI TAI RUNTIME cho moi request, dot CPU
# tren VPS 1 core. Nen san mot lan o CI = 0% CPU nen luc phuc vu.
RUN apk add --no-cache gzip brotli zstd
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
RUN set -eux; \
    find /srv -type f \
        \( -name '*.html' -o -name '*.js' -o -name '*.mjs' -o -name '*.css' \
           -o -name '*.svg' -o -name '*.json' -o -name '*.txt' -o -name '*.map' \) \
        -size +1024c > /tmp/precompress.list; \
    while IFS= read -r f; do \
        gzip   -9  -k -f       "$f"; \
        brotli -q 11 -k -f     "$f"; \
        zstd   -19 -q -f --keep "$f"; \
    done < /tmp/precompress.list; \
    rm -f /tmp/precompress.list; \
    echo "precompressed: $(find /srv -name '*.br' | wc -l) br / $(find /srv -name '*.zst' | wc -l) zst / $(find /srv -name '*.gz' | wc -l) gz"
