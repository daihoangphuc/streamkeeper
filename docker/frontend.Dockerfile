# syntax=docker/dockerfile:1
# Multi-stage: build the Vite SPA, then bake it into a Caddy image that also
# reverse-proxies the API. Codegen runs offline from the committed openapi.json.
FROM node:22-alpine AS build
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
ENV NODE_OPTIONS=--max-old-space-size=512
RUN npm run generate:api && npm run build

FROM caddy:2
RUN apk add --no-cache gzip
COPY docker/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/dist /srv
RUN find /srv -type f \( -name "*.html" -o -name "*.js" -o -name "*.css" -o -name "*.svg" \) -exec gzip -9 -k {} +