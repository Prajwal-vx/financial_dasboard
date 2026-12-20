# FinSight

FinSight is a personal finance ledger for tracking accounts, income, expenses, transfers, and NEPSE market quotes. Financial records are stored per account in SQLite for local use or PostgreSQL for deployment.

## Features

- Cookie based sign-in with HTTP-only sessions, password reset, request throttling, and user scoped ledger records
- Account balances derived from posted transactions, including internal transfers
- Category based income and spending, CSV export, monthly summaries, and transaction filtering
- Browser-local savings goals and budget caps
- NEPSE quotes from Sharesansar, with unavailable states when the feed cannot be read
- Responsive dashboard, dark and light themes, keyboard focus states, and reduced-motion support
- Contact form delivery through configured SMTP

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

Optional environment settings are listed in `.env.example`. Password reset and contact delivery need SMTP. Set `CONTACT_TO` to the mailbox that should receive contact messages. In production, also set `APP_BASE_URL`, `DATABASE_URL`, and `APP_ENV=production`; keep secrets outside source control.

## PostgreSQL and Docker

For local PostgreSQL, set `DATABASE_URL` before starting the server:

```powershell
$env:DATABASE_URL = "postgresql+psycopg://finsight:your-local-password@localhost:5432/finsight"
python -m uvicorn backend.main:app --reload
```

To start the app and PostgreSQL with Docker Compose, set a private password first:

```powershell
$env:POSTGRES_PASSWORD = "use-a-unique-local-password"
docker compose up --build
```

The Docker image includes the frontend and runs as a non-root user. The local SQLite file is ignored by Git and is not copied into the image.

## API

- `POST /api/auth/register`, `POST /api/auth/login`, `POST /api/auth/logout`
- `POST /api/auth/password-reset/request`, `POST /api/auth/password-reset/confirm`
- `GET /api/auth/session`, `GET /api/auth/me`
- `GET|POST /api/accounts`
- `GET|POST /api/categories`
- `GET|POST /api/transactions` with `limit`, `offset`, `start_date`, and `end_date`
- `DELETE /api/transactions/{id}` (soft delete)
- `GET /api/summary`, `GET /api/market`, `GET /api/health`
- `GET /api/events` (authenticated server-sent ledger change notifications)
- `POST /api/contact`

Ledger event notifications are delivered between connections handled by the same app process. The browser also refreshes periodically to recover missed events and sync changes across multiple workers.

## Security and deployment

See [SECURITY.md](SECURITY.md) for implemented safeguards and deployment limitations. Do not use an internet-facing deployment for real financial records until you have configured TLS, managed secrets, tested backups, monitoring, database migrations, and shared rate limiting for multiple workers.

## Tests

```powershell
python -m pytest -q
```

The tests use an isolated SQLite database and stub the external breached-password lookup so runs are repeatable and do not depend on that service.
