# Security notes

This file describes protections visible in the current source. It is not a third-party penetration test or a dependency vulnerability scan.

## Implemented

- Passwords are stored as Argon2id hashes. Existing PBKDF2 hashes are upgraded after a successful sign-in.
- Session tokens are random, stored as SHA-256 hashes, expire, and are delivered only in HTTP-only, Secure, SameSite=Lax cookies.
- Protected account, category, transaction, and summary queries are scoped to the signed-in user.
- Financial mutations and audit records are committed together; transaction deletion is soft deletion.
- Input schemas validate lengths, decimal precision, currencies, dates, and transaction types.
- Request bodies are capped at 1 MiB, including streamed bodies without `Content-Length`.
- Login, registration, password reset, and contact requests use shared Redis throttling when `REDIS_URL` is configured, with a process-local fallback for development without Redis.
- API routes also have a shared per-client request limit when Redis is configured.
- Transaction creation accepts `Idempotency-Key` and replays the original transaction for repeated submissions.
- Users have a role field. Administrator-only metrics are available after an account is assigned through `ADMIN_EMAIL`.
- Security headers, a restrictive Content Security Policy, and `Cache-Control: no-store` on API responses are applied.
- User supplied text is escaped where rendered into dashboard HTML.
- Password checks use the Have I Been Pwned range API; only the first five SHA-1 characters are sent.

## Current limitations

- The process-local rate limiter is intended only for development; configure and secure Redis for shared production throttling.
- The project has no Alembic migrations, MFA, or self-service account deletion.
- The Compose rollback script checks API health after a deployment. It cannot detect incorrect business behavior without deployment-specific smoke checks.
- The Compose database and Redis services are single instances. Scaling the API does not make the database or cache highly available.
- Backups stay in a local Docker volume and are not encrypted or copied off-host automatically.
- The application has no photo upload feature. Its only image asset is an SVG logo, so there are no photos to convert to WebP.
- OpenTelemetry export and administrator role assignment require environment configuration. Latency samples are held per app process.
- Password reset and contact delivery require configured SMTP. Contact messages are not stored in the database.
- Goals and budget caps are browser-local. They do not sync or appear in database backups.
- SQLite is not encrypted by the application. Use a secured database and transport layer for deployment.
- Historical charts are derived from grouped ledger queries over the most recent ten years. Market quotes depend on an external HTML page that can change.
- Chart.js and Lucide load from pinned CDN versions without Subresource Integrity.
- The test suite does not scan dependencies or validate deployment infrastructure.

## Deployment requirements

Before storing real records on a public deployment, configure HTTPS at a trusted ingress, managed secrets, a supported database, database migrations, shared rate limiting, tested backups and restores, monitoring, and an incident response process. Keep the application and API on the same origin so the session cookie remains protected.
