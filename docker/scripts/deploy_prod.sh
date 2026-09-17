#!/usr/bin/env bash
set -euo pipefail

COMPOSE_FILE="docker-compose.sqlite.prod.yml"
BACKUP_DIR="/backups/streamkeeper"
TIMESTAMP=$(date +%F_%H%M%S)

# 1. Ensure backup dir exists
mkdir -p "$BACKUP_DIR"

# 2. Backup SQLite before any migration
echo "📦 Backing up SQLite before migration..."
docker compose -f "$COMPOSE_FILE" exec api sh -c \
  "cp /data/streamkeeper/streamkeeper.db \"$BACKUP_DIR/streamkeeper-${TIMESTAMP}.db\"" || \
  echo "⚠️  Backup skipped (DB path may differ)"

# 3. Run Alembic migration
echo "🛠️  Running Alembic migration..."
docker compose -f "$COMPOSE_FILE" up -d api worker
docker compose -f "$COMPOSE_FILE" exec api sh -c "alembic upgrade head"

# 4. Wait for API healthcheck
echo "⏳ Waiting for API health..."
TIMEOUT=120
ELAPSED=0
while [ $ELAPSED -lt $TIMEOUT ]; do
  if docker compose -f "$COMPOSE_FILE" ps api | grep -q "healthy"; then
    echo "✅ API is healthy after $ELAPSED s"
    break
  fi
  sleep 2
  ELAPSED=$((ELAPSED + 2))
done
if [ $ELAPSED -ge $TIMEOUT ]; then
  echo "❌ API never became healthy within ${TIMEOUT}s – rolling back..."
  # rollback to previous image tag (simple example)
  docker compose -f "$COMPOSE_FILE" pull api
  exit 1
fi

# 5. Restart services (Caddy, worker, etc.)
echo "♻️  Restarting services..."
docker compose -f "$COMPOSE_FILE" up -d --remove-orphans

# 6. Final healthcheck gate
echo "🔍 Final health gate..."
MAX=60
ELAPSED=0
while [ $ELAPSED -lt $MAX ]; do
  if docker compose -f "$COMPOSE_FILE" ps api | grep -q "healthy"; then
    echo "✅ API is healthy after $ELAPSED s"
    break
  fi
  sleep 2
  ELAPSED=$((ELAPSED + 2))
done
if [ $ELAPSED -ge $MAX ]; then
  echo "❌ API never became healthy within ${MAX}s"
  exit 1
fi

echo "🚀 Deployment complete."