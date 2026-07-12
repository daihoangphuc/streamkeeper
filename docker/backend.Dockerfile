FROM python:3.13-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1

RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg curl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install dependencies first for better layer caching.
COPY backend/pyproject.toml ./
COPY backend/packages ./packages
COPY backend/apps ./apps
COPY backend/locales ./locales
COPY frontend ./frontend
COPY backend/alembic.ini ./

RUN pip install .

EXPOSE 8000

# Default entrypoint is the API; compose overrides `command` per service.
CMD ["uvicorn", "apps.api.main:app", "--host", "0.0.0.0", "--port", "8000"]
