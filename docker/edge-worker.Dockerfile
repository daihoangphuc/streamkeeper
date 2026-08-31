# StreamKeeper Edge Worker Node Dockerfile
FROM python:3.13-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    DEBIAN_FRONTEND=noninteractive

# Install FFmpeg and networking tools
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    ca-certificates \
    curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies
COPY backend/pyproject.toml ./
RUN pip install --no-cache-dir . psutil

# Copy application source
COPY backend/ ./

# Create scratch directory
RUN mkdir -p /data/tmp

ENV SCRATCH_DIR=/data/tmp

CMD ["python", "-m", "apps.edge_worker.main"]
