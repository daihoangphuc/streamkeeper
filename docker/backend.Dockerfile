# Stage 1: Builder
FROM python:3.13-slim AS builder

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

RUN python -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

# Copy pyproject.toml first and create stub packages to cache third-party dependencies installation
COPY backend/pyproject.toml ./
RUN mkdir -p apps packages locales && \
    touch apps/__init__.py packages/__init__.py

RUN --mount=type=cache,target=/root/.cache/pip \
    pip install .

# Copy backend source code and install it without reinstalling dependencies
COPY backend/ ./
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --no-deps .

# Strip pip, setuptools, wheel to keep venv small
RUN pip uninstall -y pip setuptools wheel

# Stage 2: Runtime
FROM python:3.13-slim AS runtime

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PATH="/opt/venv/bin:$PATH"

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

COPY --from=mwader/static-ffmpeg:7.1 /ffmpeg /ffprobe /usr/local/bin/

COPY --from=builder /opt/venv /opt/venv

WORKDIR /app
COPY backend/ ./

EXPOSE 8000

# Default entrypoint is the API; compose overrides `command` per service.
CMD ["uvicorn", "apps.api.main:app", "--host", "0.0.0.0", "--port", "8000"]

