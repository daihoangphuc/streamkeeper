# StreamKeeper

Multi-platform live-stream auto-recorder (TikTok-first) with a real-time React dashboard.
Detects when a target goes live, records the stream, post-processes the file, and stores it
to local disk or S3-compatible storage. English/Vietnamese UI.

## Architecture

```
streamkeeper/
├── backend/     # FastAPI API + poller + recorder/postprocess workers (Python 3.13)
├── frontend/    # React 19 + Vite SPA dashboard (TanStack Router/Query)
└── docker/      # docker-compose, Dockerfiles, Caddy reverse proxy
```

- **backend/** — stateless REST API, live poller, recorder workers, and background
  post-processing. See [`backend/README.md`](backend/README.md).
- **frontend/** — single-page dashboard that talks to the API same-origin via a Bearer
  API key (served by Caddy in production, Vite dev server locally).
- **docker/** — one Caddy image serves the built SPA and reverse-proxies `/api`, `/media`,
  `/openapi.json`, and the SSE stream to the API.

## Run the whole stack (one command)

Requires Docker Desktop.

```bash
docker compose -f docker/docker-compose.yml up --build -d
```

This builds the backend + frontend images and starts Postgres, Redis, the API, poller,
recorder workers, the post-process worker, and Caddy. Database migrations run automatically.

Open the dashboard at **http://localhost:9000**.

Create your first user + API key (one time):

```bash
docker compose -f docker/docker-compose.yml exec api python -m apps.bootstrap create-user you@example.com
```

Useful commands:

```bash
docker compose -f docker/docker-compose.yml logs -f   # tail logs
docker compose -f docker/docker-compose.yml down      # stop everything
```

## Local development (without Docker)

Backend:

```bash
cd backend
pip install -e '.[dev]'
uvicorn apps.api.main:app --reload
```

Frontend:

```bash
cd frontend
npm install
npm run dev        # http://localhost:5173, proxies /api to the backend
```

## Documentation

- [Backend guide](backend/README.md)
- [Tài liệu tiếng Việt](backend/DOCUMENTATION_VI.md)
- [Adapter guide](backend/ADAPTER_GUIDE.md)
- [Notice](backend/NOTICE.md)

## Configuration

Copy the example env files and fill in your values:

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

Secrets in `docker/.env` are git-ignored and never committed.
