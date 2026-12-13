# Security notes

This file describes protections visible in the current source. It is not a third-party penetration test or a dependency vulnerability scan.

## Implemented

- Passwords are stored as PBKDF2-HMAC-SHA256 hashes with per-password salts.
- Session tokens are random, stored as SHA-256 hashes, expire, and are delivered only in HTTP-only, Secure, SameSite=Lax cookies.
- Protected account, category, transaction, and summary queries are scoped to the signed-in user.
- Financial mutations and audit records are committed together; transaction deletion is soft deletion.
- Input schemas validate lengths, decimal precision, currencies, dates, and transaction types.
- Request bodies are capped at 1 MiB, including streamed bodies without `Content-Length`.
- Login, registration, password reset, and contact requests are throttled in process.
- Security headers, a restrictive Content Security Policy, and `Cache-Control: no-store` on API responses are applied.
- User supplied text is escaped where rendered into dashboard HTML.
- Password checks use the Have I Been Pwned range API; only the first five SHA-1 characters are sent.

## Current limitations

- Rate limits are process-local. They do not protect a multi-worker or multi-instance deployment without a shared limiter.
- The project has no Alembic migrations, MFA, or self-service account deletion.
- Password reset and contact delivery require configured SMTP. Contact messages are not stored in the database.
- Goals and budget caps are browser-local. They do not sync or appear in database backups.
- SQLite is not encrypted by the application. Use a secured database and transport layer for deployment.
- Historical charts are unavailable until complete ledger-derived history is implemented. Market quotes depend on an external HTML page that can change.
- Chart.js and Lucide load from pinned CDN versions without Subresource Integrity.
- The test suite does not scan dependencies or validate deployment infrastructure.

## Deployment requirements

Before storing real records on a public deployment, configure HTTPS at a trusted ingress, managed secrets, a supported database, database migrations, shared rate limiting, tested backups and restores, monitoring, and an incident response process. Keep the application and API on the same origin so the session cookie remains protected.
