# Setup guide

How to run SupplyPilot on one machine: PostgreSQL, the API, the forecasting
worker and the web app, with the demo organization loaded. Everything uses
synthetic data; no external service or API key is needed.

## Requirements

| Tool | Version | Used for |
|---|---|---|
| Node.js | 22 (≥ 20.11 works for the API) | API, web app, lint |
| pnpm | 9.12 (`corepack enable`) | workspace installs and scripts |
| Python | 3.11 or newer | forecasting worker, fixtures, demo script |
| Docker with Compose | any recent | PostgreSQL 16 and Redis 7 (`infra/compose`) |

Without Docker, any PostgreSQL 16+ you can reach on `localhost` works: set
`DATABASE_URL` to it and skip `pnpm services:up`. Migration 0001 creates the
`citext` extension, so the database user needs permission to do that. Redis is
started by Compose but nothing uses it yet.

## 1. Install and configure

```bash
pnpm install
cp .env.example .env
```

Fill in `WORKER_SERVICE_TOKEN` in `.env` (at least 32 characters; the API and
the worker must use the same value):

```bash
python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
```

The apps read their settings from the environment and do **not** load `.env`
on their own. Export it in each terminal you use:

```bash
set -a; . ./.env; set +a
```

## 2. Database

```bash
pnpm services:up      # PostgreSQL on 127.0.0.1:5432, Redis on :6379
pnpm db:migrate       # applies apps/api/migrations in order; safe to re-run
pnpm demo:seed        # demo organization + one token per role
```

`demo:seed` creates **Harbor & Pine Goods (demo)** (`harbor-pine-demo`):

- 4 users, one per role: `olivia.owner`, `marco.manager`, `bea.buyer`,
  `victor.viewer` (all `@example.com`)
- 2 warehouses (MAIN, NORTH), 3 suppliers with different delivery records
  (STEADY on time, SLOWBOAT slow but consistent, ERRATIC unpredictable) and
  6 SKUs with a preferred supplier each
- a year of stock history: opening counts, 20 delivered purchase orders
  (lead-time history for every supplier) and 84 days of daily sales
- one purchase order (PO-000021) submitted by the buyer and waiting for a
  manager

It prints one API token per user. Tokens are valid for 30 days and only their
SHA-256 hash is stored, so copy them now. Running the seed again adds no data;
it revokes the earlier demo tokens and prints new ones. The history is dated
relative to the day of the first run.

The seed refuses to run with `NODE_ENV=production`, and refuses a database
that isn't on `localhost`/`127.0.0.1`/`::1` unless you pass
`-- --allow-remote`.

## 3. Start the services

One terminal each (export `.env` first, see above):

```bash
# Forecasting worker on 127.0.0.1:8001
cd services/worker
python3 -m venv .venv && . .venv/bin/activate
pip install -e '.[dev]'
python -m supplypilot_worker

# API on :3001 (also runs the CSV import job)
pnpm api:dev

# Web app on :3000
pnpm web:dev
```

Check them:

```bash
curl -s localhost:3001/v1/health          # {"status":"ok","checks":{"database":"up"}}
curl -s localhost:3001/v1/me/organizations -H "Authorization: Bearer <manager token>"
```

Open <http://localhost:3000>, paste a token from the seed on the sign-in page
and pick the demo organization. Sign in with different tokens to see what
each role can do.

## 4. Settings

All variables are listed in `.env.example`. The ones that change behaviour:

| Variable | Where | Default | Notes |
|---|---|---|---|
| `DATABASE_URL` | API, worker | — | Required by both |
| `WORKER_URL` | API | — | Without it reorder runs and scenario runs answer `503 worker_unavailable` |
| `WORKER_SERVICE_TOKEN` | API, worker | — | Shared bearer token, ≥ 32 characters |
| `EXPLANATION_MODEL` | API | `mock` | `mock` writes deterministic explanations; `off` makes the endpoint answer 503 |
| `EXPLANATION_DAILY_TOKEN_BUDGET` | API | `50000` | Per organization and UTC day |
| `IMPORT_WORKER_POLL_MS` | API | `2000` | `0` turns the CSV import job off |
| `SUPPLYPILOT_API_URL` | web, demo script | `http://localhost:3001` | Used server-side only by the web app |

The per-app READMEs have the full lists: [API](../apps/api/README.md),
[web](../apps/web/README.md), [worker](../services/worker/README.md).

## 5. Checks

The same checks run in GitHub Actions (`.github/workflows/ci.yml`):

```bash
pnpm lint && pnpm lint:py                       # ESLint, Ruff (pip install ruff)
pnpm typecheck && pnpm test                     # database suites skip without TEST_DATABASE_URL
pnpm test:fixtures
(cd services/worker && python -m pytest)

# With an empty database for the migration check and any migrated one for the rest:
DATABASE_URL=postgres://…/empty pnpm --filter @supplypilot/api migrate:check
TEST_DATABASE_URL=$DATABASE_URL pnpm --filter @supplypilot/api test:db
(cd services/worker && TEST_DATABASE_URL=$DATABASE_URL python -m pytest tests/test_repository_db.py)
```

The API database suites each migrate into their own throwaway schema and drop
it afterwards; the worker's database tests roll their rows back.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `DATABASE_URL is required` | `.env` wasn't exported in this terminal |
| Reorder check says the worker is unavailable | Worker not running, `WORKER_URL` unset, or the two `WORKER_SERVICE_TOKEN`s differ |
| Sign-in says the token is invalid | Token expired (30 days) or replaced by a later `demo:seed` run |
| `refusing to seed demo data into …` | `DATABASE_URL` points at another host; add `-- --allow-remote` if that's intended |
| `purchase order cannot move from … to …` from the API | The status rule is enforced in the database too; reload the order |
