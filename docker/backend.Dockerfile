# Stage 1: Builder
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

# Copy pyproject.toml first and create stub packages to cache third-party dependencies installation
COPY backend/pyproject.toml ./
RUN mkdir -p apps packages locales && \
    touch apps/__init__.py packages/__init__.py

# Install dependencies using uv with BuildKit cache
RUN --mount=type=cache,target=/root/.cache/uv \
    uv pip install --no-cache .

# Copy backend source code and install it without reinstalling dependencies
COPY backend/ ./
RUN --mount=type=cache,target=/root/.cache/uv \
    uv pip install --no-deps --no-cache .

# Precompile bytecode to optimize container startup time
RUN python -m compileall -b /opt/venv /app

# Install binutils, copy static ffmpeg/ffprobe and strip them to reduce size
RUN apt-get update && apt-get install -y --no-install-recommends binutils && rm -rf /var/lib/apt/lists/*
COPY --from=mwader/static-ffmpeg:7.1 /ffmpeg /ffprobe /usr/local/bin/
RUN strip /usr/local/bin/ffmpeg /usr/local/bin/ffprobe

# Stage 2: Runtime
FROM python:3.13-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=builder /usr/local/bin/ffmpeg /usr/local/bin/ffprobe /usr/local/bin/

COPY --from=builder /opt/venv /opt/venv

WORKDIR /app
COPY backend/ ./

EXPOSE 8000

# Default entrypoint is the API; compose overrides `command` per service.
CMD ["uvicorn", "apps.api.main:app", "--host", "0.0.0.0", "--port", "8000", "--no-access-log", "--no-server-header"]


