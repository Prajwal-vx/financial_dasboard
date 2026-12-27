# FinSight

FinSight is a personal finance ledger for tracking accounts, income, expenses, transfers, and NEPSE market quotes. Financial records are stored per account in SQLite for local use or PostgreSQL for deployment.

## Features

- Cookie based sign-in with HTTP-only sessions, Argon2id password hashes, request throttling, and user scoped ledger records
- Account balances derived from posted transactions, including internal transfers
- Category based income and spending, CSV export, monthly summaries, and transaction filtering
- Browser-local savings goals and budget caps
- Browser-local recurring bill and income plans with a 30-day liquid cash forecast (plans do not post ledger transactions)
- NEPSE quotes from Sharesansar, with unavailable states when the feed cannot be read
- Responsive dashboard, dark and light themes, keyboard focus states, and reduced-motion support
- Contact form delivery through configured SMTP
- Server-side transaction search and pagination with grouped chart queries
- Brotli and gzip delivery for static assets, ETags for browser cache revalidation, and Redis market caching
- Optional OpenTelemetry traces, structured API request logs, and per-process p95 latency metrics for administrators
- Redis-backed mail jobs, idempotent transaction creation, and scheduled PostgreSQL backups in the Compose deployment

Goals and budget caps are stored in the signed-in user's browser. They are not included in database backups and do not sync between browsers.

## Project layout

```text
backend/       FastAPI app, database models, auth, and ledger logic
frontend/      HTML pages, styles, and browser scripts
tests/         API and security regression tests
app.py         Deployment entry point
```

## Run locally

```powershell
python -m pip install -r requirements-dev.txt
python -m uvicorn backend.main:app --reload
```

Open <http://127.0.0.1:8000>. The app creates `finsight.db` in the working directory, then creates an empty Cash account and starter categories when you register. API docs are available at `/docs` in development.

Optional environment settings are listed in `.env.example`. Set `REDIS_URL` to share market caching and rate limits across workers; without it, local development uses in-process rate limits. Password reset and contact delivery need SMTP. Set `CONTACT_TO` to the mailbox that should receive contact messages. In production, also set `APP_BASE_URL`, `DATABASE_URL`, and `APP_ENV=production`; keep secrets outside source control.

## PostgreSQL and Docker

For local PostgreSQL, set `DATABASE_URL` before starting the server:

```powershell
$env:DATABASE_URL = "postgresql+psycopg://finsight:your-local-password@localhost:5432/finsight"
python -m uvicorn backend.main:app --reload
```

To start the app, PostgreSQL, Redis, the proxy, mail worker, and backup service with Docker Compose, set a private password first:

```powershell
$env:POSTGRES_PASSWORD = "use-a-unique-local-password"
docker compose up --build
```

Scale the API workers behind the included proxy with `docker compose up --build --scale app=3`. Configure SMTP variables in the environment for the mail worker. PostgreSQL dumps are written daily to the `finsight-backups` volume and removed after seven days. Keep an off-host copy and test restores before relying on them.

After the first Compose start, deploy a tagged build with `./deploy/deploy.ps1 -Version 2026.03.1`. The script checks `/api/health` and restores the previous app image if the new one does not become healthy.

For OpenTelemetry export, set `OTEL_EXPORTER_OTLP_ENDPOINT` in the app environment. The administrator metrics endpoint is `/api/metrics`. Set `ADMIN_EMAIL` to an existing user account to grant administrator access.

The Docker image includes the frontend and runs as a non-root user. The local SQLite file is ignored by Git and is not copied into the image.

## API

- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`
- `POST /api/auth/password-reset/request`, `POST /api/auth/password-reset/confirm`
- `GET /api/auth/session`, `GET /api/auth/me`
- `GET|POST /api/accounts`
- `GET|POST /api/categories`
- `GET|POST /api/transactions` with `limit`, `offset`, `start_date`, and `end_date`
- `GET /api/transactions` also accepts `search`, `category_id`, `transaction_type`, and `status`, and returns `X-Total-Count`
- `GET /api/ledger-analytics` returns database-grouped chart data
- `DELETE /api/transactions/{id}` (soft delete)
- `GET /api/summary`, `GET /api/market`, `GET /api/health`, administrator-only `GET /api/metrics`
- `GET /api/events` (authenticated server-sent ledger change notifications)
- `POST /api/contact`

Ledger event notifications are delivered between connections handled by the same app process. The browser also refreshes periodically to recover missed events and sync changes across multiple workers. Each app process keeps its own rolling latency samples. Redis shares market cache and rate limits, while PostgreSQL is the source of truth for ledger records.

## Security and deployment

See [SECURITY.md](SECURITY.md) for implemented safeguards and deployment limitations. Do not use an internet-facing deployment for real financial records until you have configured TLS, managed secrets, tested backups, monitoring, database migrations, and shared rate limiting for multiple workers.

## Tests

```powershell
python -m pytest -q
```

The tests use an isolated SQLite database and stub the external breached-password lookup so runs are repeatable and do not depend on that service.
