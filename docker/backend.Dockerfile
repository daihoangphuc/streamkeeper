# Stage 1a: Pull & strip static FFmpeg + FFprobe independently so application code edits
# never invalidate the ~100MB FFmpeg strip layer in Docker build cache.
FROM debian:bookworm-slim AS ffmpeg-bin
RUN apt-get update && apt-get install -y --no-install-recommends binutils && rm -rf /var/lib/apt/lists/*
COPY --from=mwader/static-ffmpeg:8.0.1 /ffmpeg /ffprobe /usr/local/bin/
RUN strip /usr/local/bin/ffmpeg /usr/local/bin/ffprobe

# Stage 1b-rust: Build native multi-stream Rust FLV/HLS -> MPEG-TS transmuxer
# (~2-4 MiB RAM/stream vs ~40 MiB/stream per FFmpeg subprocess). Built on Debian
# Bookworm (glibc 2.36) for full forward compatibility with python:3.13-slim.
FROM rust:1.95-slim-bookworm AS transmuxer-builder
WORKDIR /app/transmuxer
RUN apt-get update \
    && apt-get install -y --no-install-recommends gcc libc6-dev \
    && rm -rf /var/lib/apt/lists/*
COPY transmuxer/Cargo.toml transmuxer/Cargo.lock ./
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    mkdir -p src && \
    echo 'pub fn _stub() {}' > src/lib.rs && \
    echo 'fn main() {}' > src/main.rs && \
    cargo build --release --locked && \
    rm -rf src \
           target/release/streamkeeper-transmuxer \
           target/release/deps/*streamkeeper_transmuxer* \
           target/release/.fingerprint/streamkeeper-transmuxer-*
COPY transmuxer/src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    touch src/lib.rs src/main.rs && \
    cargo build --release --locked

# Stage 1b: Builder
FROM python:3.13-slim AS builder

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy

WORKDIR /app

# Install uv from official image for ultra-fast dependency resolution and installation
# PIN version (không dùng :latest): tag trôi có thể tự đổi và phá build bất cứ lúc nào.
# Dependabot (.github/dependabot.yml) tự đề xuất bump. 0.12.18 = bản vá
# GHSA-2cv4-cqwr-gwf7 (path traversal khi cài wheel trên Windows).
COPY --from=ghcr.io/astral-sh/uv:0.12.18 /uv /uvx /bin/

# Create virtual environment with uv
RUN uv venv /opt/venv
ENV VIRTUAL_ENV=/opt/venv \
    PATH="/opt/venv/bin:$PATH"

# Copy project metadata and lockfile first so dependency layers are reproducible
# and remain cached while application source changes.
COPY backend/pyproject.toml backend/uv.lock ./

# Install only locked production dependencies into the runtime venv. The app
# source is imported from WORKDIR, so the project wheel/build backend is not
# needed in the runtime environment.
ENV UV_PROJECT_ENVIRONMENT=/opt/venv
RUN --mount=type=cache,target=/root/.cache/uv \
    uv sync --locked --no-dev --no-install-project

# uv bootstrap installs pip in the project venv on some base-image versions.
# The runtime uses only locked application dependencies, never pip or setuptools.
RUN rm -rf /opt/venv/lib/python3.13/site-packages/pip \
           /opt/venv/lib/python3.13/site-packages/pip-*.dist-info \
           /opt/venv/lib/python3.13/site-packages/setuptools \
           /opt/venv/lib/python3.13/site-packages/setuptools-*.dist-info \
           /opt/venv/lib/python3.13/site-packages/_distutils_hack

# Copy application source after installing locked third-party dependencies.
COPY backend/ ./

# Bake the Alembic head into the image so the stdlib-only runtime probe
# (`apps.migration_status`) never needs to import Alembic/SQLAlchemy on the VPS.
# Derived from the migrations directory here, never hardcoded in application code.
RUN python -c "from alembic.config import Config; from alembic.script import ScriptDirectory; cfg = Config('/app/alembic.ini'); cfg.set_main_option('script_location', '/app/packages/db/migrations'); print(ScriptDirectory.from_config(cfg).get_current_head())" > /app/.alembic_head \
    && test -s /app/.alembic_head

# Precompile bytecode to optimize container startup time
RUN python -m compileall -q /opt/venv /app

# Stage 2: Runtime
FROM python:3.13-slim AS runtime
ARG OS_SECURITY_EPOCH=default

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"

# Patched OS packages: Trivy scans the Debian base image too. `apt-get upgrade`
# pulls security fixes that exist in the base tag's repos (ignore-unfixed=true
# in CI means only fixable findings are reported). Keep this in the runtime
# layer so CVEs in shared libs (curl/openssl/glibc/...) do not block deploy.
RUN : "${OS_SECURITY_EPOCH}" \
    && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends curl libmimalloc3 \
    && DEBIAN_FRONTEND=noninteractive apt-get dist-upgrade -y \
    && MI_LIB="$(find /usr/lib -name 'libmimalloc.so.*' -type f | head -n 1)" \
    && test -n "${MI_LIB}" \
    && ln -sf "${MI_LIB}" /usr/local/lib/libmimalloc.so \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*
# Dùng dist-upgrade (không phải upgrade) để lấy cả bản vá cần đổi dependency.
# Việc đổi dòng này cũng invalidate GHA layer cache (deploy.yml:168-169) —
# nếu không, lớp apt cũ được tái dùng và Trivy DB mới sẽ báo CVE đã có fix.

# Runtime never installs packages. Remove the base image's pip/setuptools
# tooling and pip-vendored libraries from the final image; app dependencies
# are already installed from uv.lock in /opt/venv.
RUN rm -rf /usr/local/lib/python3.13/site-packages/pip \
           /usr/local/lib/python3.13/site-packages/pip-*.dist-info \
           /usr/local/lib/python3.13/site-packages/setuptools \
           /usr/local/lib/python3.13/site-packages/setuptools-*.dist-info \
           /usr/local/lib/python3.13/site-packages/_distutils_hack \
           /usr/local/lib/python3.13/ensurepip \
           /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.13

RUN addgroup --system --gid 10001 streamkeeper \
    && adduser --system --uid 10001 --ingroup streamkeeper --no-create-home streamkeeper \
    && mkdir -p /data/streamkeeper /data/media /data/tmp /data/tg-cache \
    && chown -R 10001:10001 /data/streamkeeper /data/media /data/tmp /data/tg-cache

COPY --from=ffmpeg-bin /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/bin/
COPY --from=transmuxer-builder /app/transmuxer/target/release/streamkeeper-transmuxer /usr/local/bin/streamkeeper-transmuxer

COPY --from=builder /opt/venv /opt/venv

WORKDIR /app
COPY --from=builder /app /app

# Microsoft Research mimalloc (ISMM 2019): sharded 64 KiB pages + rapid OS purge
# prevent glibc ptmalloc2 heap retention/fragmentation on a 1 GiB RAM VPS.
ENV LD_PRELOAD=/usr/local/lib/libmimalloc.so \
    MIMALLOC_PURGE_DELAY=1000 \
    MIMALLOC_EAGER_COMMIT=0

USER 10001:10001
RUN /usr/local/bin/streamkeeper-transmuxer --version \
    && python -c "import pydantic_core, uvloop, httptools; print('runtime ok')"

EXPOSE 8000

# Default entrypoint is the API; compose overrides `command` per service.
CMD ["uvicorn", "apps.api.main:app", "--host", "0.0.0.0", "--port", "8000", "--loop", "uvloop", "--http", "httptools", "--no-access-log", "--no-server-header", "--timeout-keep-alive", "30", "--timeout-graceful-shutdown", "15", "--limit-concurrency", "512", "--backlog", "512"]
