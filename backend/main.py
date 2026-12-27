import asyncio
import hashlib
import json
import math
import os
import re
import secrets
import smtplib
from collections import deque
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from email.message import EmailMessage
from html.parser import HTMLParser
from pathlib import Path
from threading import Lock
from time import monotonic

import httpx
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import (
    FileResponse,
    JSONResponse,
    RedirectResponse,
    StreamingResponse,
)
from sqlalchemy import delete, func, inspect, or_, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from backend.shared_cache import (
    RateLimitStoreUnavailable,
    get_market_cache,
    set_market_cache,
    shared_rate_limit_retry_after,
)

from backend.db import Base, engine, get_db
from backend.delivery import deliver_asset
from backend.jobs import enqueue_contact_email
from backend.telemetry import RequestTelemetry, configure_tracing, latency_snapshot
from backend.ledger import account_balance, create_transaction, get_account_balances
from backend.models import (
    Account,
    AuditLog,
    Category,
    IdempotencyRecord,
    PasswordResetToken,
    SessionToken,
    Transaction,
    User,
)
from backend.schemas import (
    AccountBalanceSummary,
    AccountInput,
    AccountOutput,
    AuthResponse,
    AuthSessionOutput,
    CategoryInput,
    CategoryOutput,
    ContactInput,
    EmailInput,
    LoginInput,
    PasswordResetInput,
    RegisterInput,
    SummaryOutput,
    TransactionInput,
    TransactionOutput,
    UserOutput,
)
from backend.security import (
    DUMMY_PASSWORD_HASH,
    SESSION_COOKIE_NAME,
    get_current_user,
    hash_password,
    issue_session,
    password_needs_rehash,
    resolve_current_user,
    session_ttl_hours,
    verify_password,
)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    Base.metadata.create_all(bind=engine)
    user_columns = {column["name"] for column in inspect(engine).get_columns("users")}
    if "role" not in user_columns:
        with engine.begin() as connection:
            connection.execute(text("ALTER TABLE users ADD COLUMN role VARCHAR(16) NOT NULL DEFAULT 'user'"))
    idempotency_columns = {column["name"] for column in inspect(engine).get_columns("idempotency_records")}
    if "request_hash" not in idempotency_columns:
        with engine.begin() as connection:
            connection.execute(text("ALTER TABLE idempotency_records ADD COLUMN request_hash VARCHAR(64) NOT NULL DEFAULT ''"))
    admin_email = os.getenv("ADMIN_EMAIL", "").strip().lower()
    if admin_email:
        with engine.begin() as connection:
            connection.execute(
                text("UPDATE users SET role = 'admin' WHERE lower(email) = :email"),
                {"email": admin_email},
            )
    yield


production = os.getenv("APP_ENV", "development").lower() == "production"
app = FastAPI(
    title="FinSight API",
    version="0.1.0",
    lifespan=lifespan,
    docs_url=None if production else "/docs",
    redoc_url=None if production else "/redoc",
    openapi_url=None if production else "/openapi.json",
)
class RequestBodySizeLimitMiddleware:
    def __init__(self, app, max_bytes: int = 1_048_576):
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # Browsers send no request body for these methods. Let Starlette keep
        # the original receive channel so its disconnect monitor does not see
        # a synthetic disconnect after this middleware buffers an empty body.
        if scope["method"] in {"GET", "HEAD", "OPTIONS"}:
            await self.app(scope, receive, send)
            return

        content_length = next(
            (value for key, value in scope["headers"] if key.lower() == b"content-length"),
            None,
        )
        if content_length is not None:
            try:
                declared_size = int(content_length)
            except ValueError:
                response = JSONResponse(status_code=400, content={"detail": "Invalid Content-Length header"})
                await response(scope, receive, send)
                return
            if declared_size > self.max_bytes:
                response = JSONResponse(status_code=413, content={"detail": "Request payload too large"})
                await response(scope, receive, send)
                return

        body_chunks = []
        received_size = 0
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            if message["type"] != "http.request":
                continue
            chunk = message.get("body", b"")
            received_size += len(chunk)
            if received_size > self.max_bytes:
                response = JSONResponse(status_code=413, content={"detail": "Request payload too large"})
                await response(scope, receive, send)
                return
            body_chunks.append(chunk)
            if not message.get("more_body", False):
                break

        body = b"".join(body_chunks)
        body_sent = False

        async def replay_body():
            nonlocal body_sent
            if body_sent:
                return await receive()
            body_sent = True
            return {"type": "http.request", "body": body, "more_body": False}

        await self.app(scope, replay_body, send)


app.add_middleware(RequestBodySizeLimitMiddleware)
configure_tracing()
app.add_middleware(RequestTelemetry)


class RequestTimeoutMiddleware:
    def __init__(self, wrapped_app, seconds: float = 30):
        self.app = wrapped_app
        self.seconds = seconds

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("path") == "/api/events":
            await self.app(scope, receive, send)
            return
        try:
            await asyncio.wait_for(self.app(scope, receive, send), timeout=self.seconds)
        except asyncio.TimeoutError:
            response = JSONResponse(status_code=504, content={"detail": "Request timed out. Please retry."})
            await response(scope, receive, send)


app.add_middleware(RequestTimeoutMiddleware)
FRONTEND_ROOT = Path(__file__).resolve().parent.parent / "frontend"


class AuthRateLimiter:
    def __init__(self, limit: int = 5, window_seconds: int = 900, max_clients: int = 4096):
        self.limit = limit
        self.window_seconds = window_seconds
        self.max_clients = max_clients
        self.attempts: dict[str, deque[float]] = {}
        self.lock = Lock()

    def retry_after(self, client_ip: str) -> int | None:
        now = monotonic()
        cutoff = now - self.window_seconds
        with self.lock:
            attempts = self.attempts.get(client_ip)
            if attempts is None:
                if len(self.attempts) >= self.max_clients:
                    for known_ip, known_attempts in list(self.attempts.items()):
                        while known_attempts and known_attempts[0] <= cutoff:
                            known_attempts.popleft()
                        if not known_attempts:
                            del self.attempts[known_ip]
                    if len(self.attempts) >= self.max_clients:
                        return self.window_seconds
                attempts = self.attempts.setdefault(client_ip, deque())
            while attempts and attempts[0] <= cutoff:
                attempts.popleft()
            if len(attempts) >= self.limit:
                return max(1, int(attempts[0] + self.window_seconds - now + 0.999))
            attempts.append(now)
            return None

    def clear(self):
        with self.lock:
            self.attempts.clear()


auth_rate_limiter = AuthRateLimiter()
api_rate_limiter = AuthRateLimiter(limit=120, window_seconds=60, max_clients=12000)

# Per-process change notifications keep connected browsers in sync without
# forcing every browser to reload the entire ledger on a tight timer.
_ledger_subscribers: dict[int, set[tuple[asyncio.AbstractEventLoop, asyncio.Queue]]] = {}
_ledger_subscribers_lock = Lock()


def publish_ledger_change(user_id: int) -> None:
    with _ledger_subscribers_lock:
        queues = tuple(_ledger_subscribers.get(user_id, ()))
    for loop, queue in queues:
        def deliver(target=queue):
            if target.empty():
                target.put_nowait("changed")
        if not loop.is_closed():
            loop.call_soon_threadsafe(deliver)
LIVE_MARKET_SOURCE_URL = "https://www.sharesansar.com/live-trading"
LIVE_MARKET_LIMIT = 50
LIVE_MARKET_CACHE_SECONDS = 30
_market_cache_lock = Lock()
_market_cache_assets = None
_market_cache_expires_at = 0.0
_market_circuit_failures = 0
_market_circuit_open_until = 0.0


class _LiveMarketTableParser(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.in_market_table = False
        self.current_row = None
        self.current_cell = None
        self.rows = []
        self.page_text = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == "table" and attributes.get("id") == "headFixed":
            self.in_market_table = True
        elif self.in_market_table and tag == "tr":
            self.current_row = []
        elif self.in_market_table and tag in {"td", "th"} and self.current_row is not None:
            self.current_cell = []

    def handle_data(self, data):
        self.page_text.append(data)
        if self.current_cell is not None:
            self.current_cell.append(data)

    def handle_endtag(self, tag):
        if not self.in_market_table:
            return
        if tag in {"td", "th"} and self.current_cell is not None:
            self.current_row.append(" ".join("".join(self.current_cell).split()))
            self.current_cell = None
        elif tag == "tr" and self.current_row is not None:
            self.rows.append(self.current_row)
            self.current_row = None
        elif tag == "table":
            self.in_market_table = False


def _market_number(value):
    try:
        number = float(value.replace(",", "").strip())
        return number if math.isfinite(number) else None
    except (TypeError, ValueError):
        return None


def _fetch_live_market_assets():
    global _market_cache_assets, _market_cache_expires_at
    global _market_circuit_failures, _market_circuit_open_until
    with _market_cache_lock:
        now = monotonic()
        if _market_cache_assets is not None and now < _market_cache_expires_at:
            return _market_cache_assets
        if now < _market_circuit_open_until:
            raise HTTPException(status_code=503, detail="NEPSE market source is temporarily unavailable")
        shared = get_market_cache()
        if shared is not None:
            _market_cache_assets = shared
            _market_cache_expires_at = now + min(5, LIVE_MARKET_CACHE_SECONDS)
            return shared
        try:
            response = httpx.get(LIVE_MARKET_SOURCE_URL, timeout=5,
                headers={"User-Agent": "Mozilla/5.0", "Accept": "text/html"})
            if response.status_code != 200:
                raise httpx.HTTPStatusError(
                    "Market source returned an error", request=response.request,
                    response=response,
                )
        except httpx.HTTPError:
            _market_circuit_failures += 1
            if _market_circuit_failures >= 3:
                _market_circuit_open_until = monotonic() + 20
                _market_circuit_failures = 0
            raise
        _market_circuit_failures = 0

        parser = _LiveMarketTableParser()
        parser.feed(response.text)
        fetched_at = datetime.now(timezone.utc).isoformat()
        source_text = " ".join(parser.page_text)
        source_status = re.search(
            r"As of\s*: ?\s*(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})\s+(Market Open|Market Closed)",
            source_text, re.IGNORECASE)
        source_timestamp = source_status.group(1) if source_status else None
        market_status = source_status.group(2).title() if source_status else "Status unavailable"
        assets = []
        for row in parser.rows:
            if len(row) < 10 or row[1].strip().upper() == "SYMBOL":
                continue
            symbol = row[1].strip().upper()
            price, change = _market_number(row[2]), _market_number(row[3])
            change_pct, day_high = _market_number(row[4]), _market_number(row[6])
            day_low, volume = _market_number(row[7]), _market_number(row[8])
            if (not re.fullmatch(r"[A-Z0-9.-]{1,20}", symbol) or price is None or price <= 0
                    or change is None or change_pct is None or volume is None or volume < 0):
                continue
            assets.append({
                "id": symbol.lower(), "symbol": symbol, "name": symbol,
                "category": "active", "isIndex": False,
                "priceNPR": round(price, 2), "changePct": round(change_pct, 2),
                "changeNPR": round(change, 2),
                "dayLow": round(day_low if day_low is not None else price, 2),
                "dayHigh": round(day_high if day_high is not None else price, 2),
                "volume": int(volume), "cap": "—", "history": [price],
                "fetchedAt": fetched_at, "sourceTimestamp": source_timestamp,
                "marketStatus": market_status,
            })
        assets.sort(key=lambda asset: asset["volume"], reverse=True)
        if len(assets) < LIVE_MARKET_LIMIT:
            raise HTTPException(status_code=503, detail="NEPSE market source returned fewer than 50 securities")
        _market_cache_assets = assets[:LIVE_MARKET_LIMIT]
        _market_cache_expires_at = monotonic() + LIVE_MARKET_CACHE_SECONDS
        set_market_cache(_market_cache_assets, LIVE_MARKET_CACHE_SECONDS)
        return _market_cache_assets


def _send_email(email: str, subject: str, body: str) -> None:
    host = os.getenv("SMTP_HOST")
    if not host:
        if production:
            raise HTTPException(status_code=503, detail="Email delivery is temporarily unavailable.")
        return
    message = EmailMessage()
    message["Subject"] = subject
    message["From"] = os.getenv("SMTP_FROM", "no-reply@localhost")
    message["To"] = email
    message.set_content(body)
    try:
        port = int(os.getenv("SMTP_PORT", "587"))
    except ValueError as error:
        raise HTTPException(status_code=503, detail="Email delivery is temporarily unavailable.") from error
    with smtplib.SMTP(host, port, timeout=10) as smtp:
        if os.getenv("SMTP_STARTTLS", "true").lower() == "true":
            smtp.starttls()
        username, password = os.getenv("SMTP_USERNAME"), os.getenv("SMTP_PASSWORD")
        if username and password:
            smtp.login(username, password)
        smtp.send_message(message)


def _send_contact_email(payload: ContactInput) -> None:
    host = os.getenv("SMTP_HOST")
    recipient = os.getenv("CONTACT_TO")
    if not host or not recipient:
        raise HTTPException(status_code=503, detail="Contact messages are not configured yet.")

    subjects = {
        "general": "General inquiry",
        "support": "Technical support",
        "feedback": "Feedback",
        "bug": "Bug report",
        "feature": "Feature request",
        "security": "Security concern",
        "other": "Other",
    }
    message = EmailMessage()
    message["Subject"] = f"FinSight contact: {subjects[payload.subject]}"
    message["From"] = os.getenv("SMTP_FROM", "no-reply@localhost")
    message["To"] = recipient
    message["Reply-To"] = str(payload.email)
    message.set_content(f"Name: {payload.name}\nEmail: {payload.email}\n\n{payload.message}")

    try:
        port = int(os.getenv("SMTP_PORT", "587"))
    except ValueError as error:
        raise HTTPException(status_code=503, detail="Contact delivery is temporarily unavailable.") from error
    with smtplib.SMTP(host, port, timeout=10) as smtp:
        if os.getenv("SMTP_STARTTLS", "true").lower() == "true":
            smtp.starttls()
        username, password = os.getenv("SMTP_USERNAME"), os.getenv("SMTP_PASSWORD")
        if username and password:
            smtp.login(username, password)
        smtp.send_message(message)


def _password_is_compromised(password: str) -> bool:
    digest = hashlib.sha1(password.encode("utf-8")).hexdigest().upper()
    response = httpx.get(
        f"https://api.pwnedpasswords.com/range/{digest[:5]}", timeout=3,
        headers={"Add-Padding": "true", "User-Agent": "FinSight-password-check"},
    )
    response.raise_for_status()
    return any(line.split(":", 1)[0].upper() == digest[5:] for line in response.text.splitlines() if ":" in line)

@app.middleware("http")
async def apply_security_controls(request: Request, call_next):
    response = None
    if request.url.path.startswith("/api/") and request.url.path != "/api/health":
        client_ip = request.client.host if request.client else "unknown"
        try:
            shared_retry_after = shared_rate_limit_retry_after(
                f"api:{client_ip}", api_rate_limiter.limit, api_rate_limiter.window_seconds
            )
        except RateLimitStoreUnavailable:
            response = JSONResponse(
                status_code=503,
                content={"detail": "Request protection is temporarily unavailable."},
                headers={"Retry-After": "1"},
            )
        else:
            retry_after = (
                api_rate_limiter.retry_after(client_ip)
                if shared_retry_after is None
                else shared_retry_after or None
            )
            if retry_after is not None:
                response = JSONResponse(
                    status_code=429,
                    content={"detail": "Too many requests. Try again later."},
                    headers={"Retry-After": str(retry_after)},
                )

    if response is None and request.method == "POST" and request.url.path in {
        "/api/auth/login", "/api/auth/register",
        "/api/auth/password-reset/request", "/api/auth/password-reset/confirm",
        "/api/contact",
    }:
        client_ip = request.client.host if request.client else "unknown"
        try:
            payload = await request.json()
            email = str(payload.get("email", "")).strip().lower()[:254]
        except Exception:
            email = ""
        rate_key = f"{client_ip}:contact" if request.url.path == "/api/contact" else f"{client_ip}:{email}"
        try:
            shared_retry_after = shared_rate_limit_retry_after(
                rate_key, auth_rate_limiter.limit, auth_rate_limiter.window_seconds
            )
        except RateLimitStoreUnavailable:
            response = JSONResponse(
                status_code=503,
                content={"detail": "Request protection is temporarily unavailable."},
                headers={"Retry-After": "1"},
            )
        else:
            retry_after = (
                auth_rate_limiter.retry_after(rate_key)
                if shared_retry_after is None
                else shared_retry_after or None
            )
            if retry_after is not None:
                response = JSONResponse(
                    status_code=429,
                    content={"detail": "Too many requests. Try again later."},
                    headers={"Retry-After": str(retry_after)},
                )
            else:
                response = await call_next(request)
    elif response is None:
        response = await call_next(request)

    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' https://unpkg.com https://cdn.jsdelivr.net; "
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
        "font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; "
        "connect-src 'self'; object-src 'none'; base-uri 'self'; "
        "frame-ancestors 'none'; form-action 'self'"
    )
    if request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-store"
    else:
        response.headers.setdefault("Cache-Control", "no-cache")
    if production:
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(FRONTEND_ROOT / "login.html")


@app.get("/login", include_in_schema=False)
def login_page(request: Request, db: Session = Depends(get_db)):
    # SECURITY: If user is already authenticated, redirect to dashboard
    try:
        user = resolve_current_user(request=request, db=db)
        if user:
            return FileResponse(FRONTEND_ROOT / "index.html")
    except HTTPException:
        pass
    return FileResponse(FRONTEND_ROOT / "login.html")


@app.get("/dashboard", include_in_schema=False)
def dashboard(request: Request, db: Session = Depends(get_db)):
    # SECURITY: Check if user is authenticated before serving dashboard
    try:
        user = resolve_current_user(request=request, db=db)
        if user:
            return FileResponse(FRONTEND_ROOT / "index.html")
    except HTTPException:
        pass
    # Not authenticated - redirect to login
    return FileResponse(FRONTEND_ROOT / "login.html")


@app.get("/reset-password", include_in_schema=False)
def reset_password_page():
    return FileResponse(FRONTEND_ROOT / "reset-password.html")


@app.get("/reset-password.js", include_in_schema=False)
def reset_password_script(request: Request):
    return deliver_asset(request, FRONTEND_ROOT / "reset-password.js", "text/javascript")


@app.get("/styles.css", include_in_schema=False)
def styles(request: Request):
    return deliver_asset(request, FRONTEND_ROOT / "styles.css", "text/css")


@app.get("/robots.txt", include_in_schema=False)
def robots():
    return FileResponse(FRONTEND_ROOT / "robots.txt", media_type="text/plain")


@app.get("/privacy", include_in_schema=False)
def privacy_page():
    return FileResponse(FRONTEND_ROOT / "privacy.html")


@app.get("/terms", include_in_schema=False)
def terms_page():
    return FileResponse(FRONTEND_ROOT / "terms.html")


@app.get("/contact", include_in_schema=False)
def contact_page():
    return FileResponse(FRONTEND_ROOT / "contact.html")


@app.get("/faq", include_in_schema=False)
def faq_page():
    return FileResponse(FRONTEND_ROOT / "faq.html")


@app.post("/api/contact")
def submit_contact(payload: ContactInput):
    if enqueue_contact_email(payload):
        return {"detail": "Your message has been queued for delivery. Thank you for getting in touch."}
    try:
        _send_contact_email(payload)
    except (OSError, smtplib.SMTPException) as error:
        raise HTTPException(status_code=503, detail="Your message could not be sent. Please try again later.") from error
    return {"detail": "Your message has been sent. Thank you for getting in touch."}


@app.get("/404.html", include_in_schema=False)
def custom_404():
    return FileResponse(FRONTEND_ROOT / "404.html", status_code=404)


# 301 Redirect handler for old routes
@app.get("/index.html", include_in_schema=False)
def redirect_index():
    return RedirectResponse(url="/dashboard", status_code=301)


# Catch-all 404 handler
@app.exception_handler(404)
async def custom_404_handler(request: Request, exc):
    return FileResponse(FRONTEND_ROOT / "404.html", status_code=404)


@app.get("/logo.svg", include_in_schema=False)
def logo(request: Request):
    return deliver_asset(request, FRONTEND_ROOT / "logo.svg", "image/svg+xml")


@app.get("/app.js", include_in_schema=False)
def frontend_script(request: Request):
    return deliver_asset(request, FRONTEND_ROOT / "app.js", "text/javascript")


@app.get("/login.js", include_in_schema=False)
def login_script(request: Request):
    return deliver_asset(request, FRONTEND_ROOT / "login.js", "text/javascript")


@app.get("/contact.js", include_in_schema=False)
def contact_script(request: Request):
    return deliver_asset(request, FRONTEND_ROOT / "contact.js", "text/javascript")


@app.get("/api/health")
def health():
    return {"status": "ok"}


def require_admin(user: User = Depends(get_current_user)) -> User:
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Administrator access is required")
    return user


@app.get("/api/metrics")
def metrics(_user: User = Depends(require_admin)):
    return {"routes": latency_snapshot(), "window": "last 1000 responses per route per process"}


@app.get("/api/events")
async def ledger_events(user: User = Depends(get_current_user)):
    queue: asyncio.Queue = asyncio.Queue(maxsize=1)
    subscriber = (asyncio.get_running_loop(), queue)
    with _ledger_subscribers_lock:
        _ledger_subscribers.setdefault(user.id, set()).add(subscriber)

    async def stream():
        try:
            yield "event: ready\ndata: {}\n\n"
            # Revalidate the cookie on a fresh request at least once a minute.
            for _ in range(2):
                try:
                    await asyncio.wait_for(queue.get(), timeout=25)
                    yield "event: ledger\ndata: {}\n\n"
                except asyncio.TimeoutError:
                    yield ": keep-alive\n\n"
        finally:
            with _ledger_subscribers_lock:
                listeners = _ledger_subscribers.get(user.id)
                if listeners:
                    listeners.discard(subscriber)
                    if not listeners:
                        _ledger_subscribers.pop(user.id, None)

    return StreamingResponse(stream(), media_type="text/event-stream", headers={
        "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"
    })


@app.get("/api/market")
def live_market():
    try:
        return _fetch_live_market_assets()
    except httpx.HTTPError as error:
        raise HTTPException(status_code=503, detail="NEPSE market source unavailable") from error


@app.get("/api/auth/register", include_in_schema=False)
def register_get():
    raise HTTPException(status_code=405, detail="Use POST to create an account")


@app.post("/api/auth/register", response_model=AuthResponse, status_code=201)
def register(payload: RegisterInput, db: Session = Depends(get_db)):
    # HIBP k-anonymity range query: only the first 5 SHA-1 hex characters leave the server.
    try:
        if _password_is_compromised(payload.password):
            raise HTTPException(status_code=422, detail="Choose a password that has not appeared in a known data breach.")
    except httpx.HTTPError:
        # Availability fallback: length policy still applies if HIBP is unreachable.
        pass
    user = User(
        name=payload.name.strip(),
        email=payload.email.strip().lower(),
        password_hash=hash_password(payload.password),
        currency=payload.currency.upper(),
    )
    db.add(user)
    try:
        db.flush()
        categories = [
            ("Income", "income"), ("Housing & Rent", "expense"), ("Food & Groceries", "expense"),
            ("Education & Tuition", "expense"), ("Health & Medical Care", "expense"),
            ("Utilities & Bills", "expense"), ("Transport & Fuel", "expense"),
            ("NEPSE & Investments", "expense"), ("Shopping & Lifestyle", "expense"),
            ("Entertainment & Travel", "expense"), ("Family & Festivals", "expense"),
        ]
        db.add_all([Category(user_id=user.id, name=name, type=kind) for name, kind in categories])
        db.add(Account(user_id=user.id, name="Cash", account_type="cash", currency=payload.currency.upper(), opening_balance=Decimal("0.00")))
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="An account with this email already exists")
    response = JSONResponse(
        content=AuthResponse(
            user=UserOutput(id=user.id, name=user.name, email=user.email, currency=user.currency),
        ).model_dump(mode="json"),
        status_code=201,
    )
    # Keep sign-in explicit; no verification email or token is required.
    return response


@app.post("/api/auth/password-reset/request")
def request_password_reset(payload: EmailInput, request: Request, db: Session = Depends(get_db)):
    user = db.scalar(select(User).where(User.email == payload.email.strip().lower()))
    if user is not None:
        db.execute(delete(PasswordResetToken).where(PasswordResetToken.user_id == user.id))
        token = secrets.token_urlsafe(32)
        db.add(PasswordResetToken(
            user_id=user.id,
            token_hash=hashlib.sha256(token.encode()).hexdigest(),
            expires_at=datetime.now(timezone.utc) + timedelta(minutes=30),
        ))
        db.commit()
        base_url = os.getenv("APP_BASE_URL", str(request.base_url).rstrip("/"))
        reset_url = f"{base_url}/reset-password#token={token}"
        try:
            _send_email(user.email, "Reset your FinSight password", f"Reset your FinSight password: {reset_url}")
        except (OSError, smtplib.SMTPException):
            pass
        if not production and not os.getenv("SMTP_HOST"):
            return {"detail": "If the account exists, a reset link is available.", "reset_url": reset_url}
    return {"detail": "If the account exists, a reset email will be sent."}


@app.post("/api/auth/password-reset/confirm")
def confirm_password_reset(payload: PasswordResetInput, db: Session = Depends(get_db)):
    try:
        if _password_is_compromised(payload.password):
            raise HTTPException(status_code=422, detail="Choose a password that has not appeared in a known data breach.")
    except httpx.HTTPError:
        pass
    token_hash = hashlib.sha256(payload.token.encode()).hexdigest()
    reset = db.scalar(select(PasswordResetToken).where(PasswordResetToken.token_hash == token_hash))
    now = datetime.now(timezone.utc)
    if reset is None:
        raise HTTPException(status_code=400, detail="Reset link is invalid or expired.")
    expires_at = reset.expires_at.replace(tzinfo=timezone.utc) if reset.expires_at.tzinfo is None else reset.expires_at
    if expires_at <= now:
        db.delete(reset)
        db.commit()
        raise HTTPException(status_code=400, detail="Reset link is invalid or expired.")
    user = db.get(User, reset.user_id)
    if user is None:
        raise HTTPException(status_code=400, detail="Reset link is invalid or expired.")
    user.password_hash = hash_password(payload.password)
    db.execute(delete(PasswordResetToken).where(PasswordResetToken.user_id == user.id))
    db.execute(delete(SessionToken).where(SessionToken.user_id == user.id))
    db.commit()
    return {"detail": "Password updated. Sign in with your new password."}


@app.get("/api/auth/login", include_in_schema=False)
def login_get():
    raise HTTPException(status_code=405, detail="Use POST to sign in")


@app.post("/api/auth/login", response_model=AuthResponse)
def login(payload: LoginInput, db: Session = Depends(get_db)):
    user = db.scalar(select(User).where(User.email == payload.email.strip().lower()))
    password_ok = verify_password(payload.password, user.password_hash if user else DUMMY_PASSWORD_HASH)
    if user is None or not password_ok:
        raise HTTPException(status_code=401, detail="Email or password is incorrect")
    if password_needs_rehash(user.password_hash):
        user.password_hash = hash_password(payload.password)
    token = issue_session(db, user)
    db.commit()
    response = JSONResponse(
        content=AuthResponse(
            user=UserOutput(id=user.id, name=user.name, email=user.email, currency=user.currency),
        ).model_dump(mode="json"),
    )
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        samesite="lax",
        # Local development runs over plain HTTP; production must use HTTPS.
        secure=production,
        path="/",
        max_age=session_ttl_hours() * 3600,
    )
    return response


@app.post("/api/auth/logout", status_code=204)
def logout(
    request: Request,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    raw_token = request.cookies.get(SESSION_COOKIE_NAME)
    if raw_token is None:
        response = Response(status_code=204)
        response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", samesite="lax", secure=production)
        return response
    token_hash = hashlib.sha256(raw_token.encode()).hexdigest()
    session = db.scalar(select(SessionToken).where(SessionToken.user_id == user.id, SessionToken.token_hash == token_hash))
    if session:
        db.delete(session)
        db.commit()
    response = Response(status_code=204)
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", samesite="lax", secure=production)
    return response


@app.get("/api/auth/session", response_model=AuthSessionOutput)
def session_status(request: Request, db: Session = Depends(get_db)):
    try:
        user = resolve_current_user(request=request, db=db)
    except HTTPException:
        return AuthSessionOutput(authenticated=False, user=None)
    return AuthSessionOutput(
        authenticated=True,
        user=UserOutput(id=user.id, name=user.name, email=user.email, currency=user.currency),
    )


@app.get("/api/auth/me", response_model=UserOutput)
def me(user: User = Depends(get_current_user)):
    return UserOutput(id=user.id, name=user.name, email=user.email, currency=user.currency)


@app.get("/api/categories", response_model=list[CategoryOutput])
def list_categories(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    return db.scalars(select(Category).where(Category.user_id == user.id).order_by(Category.name)).all()


@app.post("/api/categories", response_model=CategoryOutput, status_code=201)
def add_category(payload: CategoryInput, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    existing = db.scalar(select(Category).where(
        Category.user_id == user.id,
        func.lower(Category.name) == payload.name.lower(),
        Category.type == payload.type,
    ))
    if existing:
        raise HTTPException(status_code=409, detail="A category with this name and type already exists")
    category = Category(
        user_id=user.id,
        name=payload.name,
        type=payload.type,
        icon=payload.icon,
        color=payload.color,
    )
    db.add(category)
    db.flush()
    db.add(AuditLog(
        user_id=user.id,
        action="category.created",
        entity_type="category",
        entity_id=category.id,
        new_value=json.dumps({"name": category.name, "type": category.type}),
    ))
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(category)
    publish_ledger_change(user.id)
    return category


@app.get("/api/accounts", response_model=list[AccountOutput])
def list_accounts(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    accounts = db.scalars(select(Account).where(Account.user_id == user.id, Account.status == "active").order_by(Account.id)).all()
    balances = get_account_balances(db, user.id, accounts)
    return [
        AccountOutput(
            id=account.id,
            name=account.name,
            account_type=account.account_type,
            institution=account.institution,
            currency=account.currency,
            opening_balance=account.opening_balance,
            current_balance=balances[account.id],
        )
        for account in accounts
    ]


@app.post("/api/accounts", response_model=AccountOutput, status_code=201)
def add_account(payload: AccountInput, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if payload.currency != user.currency:
        raise HTTPException(status_code=422, detail=f"Accounts must use your workspace currency ({user.currency})")
    existing = db.scalar(select(Account).where(
        Account.user_id == user.id,
        func.lower(Account.name) == payload.name.lower(),
        Account.status == "active",
    ))
    if existing:
        raise HTTPException(status_code=409, detail="An account with this name already exists")
    account = Account(user_id=user.id, **payload.model_dump())
    db.add(account)
    db.flush()
    db.add(AuditLog(
        user_id=user.id,
        action="account.created",
        entity_type="account",
        entity_id=account.id,
        new_value=json.dumps({"name": account.name, "account_type": account.account_type, "opening_balance": str(account.opening_balance)}),
    ))
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    db.refresh(account)
    result = account_output(db, account)
    publish_ledger_change(user.id)
    return result


def account_output(db: Session, account: Account) -> AccountOutput:
    return AccountOutput(
        id=account.id,
        name=account.name,
        account_type=account.account_type,
        institution=account.institution,
        currency=account.currency,
        opening_balance=account.opening_balance,
        current_balance=account_balance(db, account),
    )


@app.get("/api/transactions", response_model=list[TransactionOutput])
def list_transactions(
    response: Response,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    start_date: date | None = None,
    end_date: date | None = None,
    search: str | None = Query(default=None, max_length=120),
    category_id: int | None = Query(default=None, gt=0),
    transaction_type: str | None = Query(default=None, pattern="^(income|expense|transfer)$"),
    status: str | None = Query(default=None, pattern="^(posted|pending)$"),
):
    if start_date and end_date and start_date > end_date:
        raise HTTPException(status_code=422, detail="start_date cannot be after end_date")
    query = select(Transaction).where(Transaction.user_id == user.id, Transaction.deleted_at.is_(None))
    if start_date:
        query = query.where(Transaction.transaction_date >= start_date)
    if end_date:
        query = query.where(Transaction.transaction_date <= end_date)
    if category_id:
        query = query.where(Transaction.category_id == category_id)
    if transaction_type:
        query = query.where(Transaction.type == transaction_type)
    if status:
        query = query.where(Transaction.status == status)
    if search:
        pattern = "%" + search.strip().replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        matching_accounts = select(Account.id).where(Account.user_id == user.id, Account.name.ilike(pattern, escape="\\"))
        query = query.where(or_(
            Transaction.description.ilike(pattern, escape="\\"),
            Transaction.account_id.in_(matching_accounts),
            Transaction.destination_account_id.in_(matching_accounts),
        ))
    response.headers["X-Total-Count"] = str(db.scalar(select(func.count()).select_from(query.subquery())) or 0)
    return db.scalars(query.order_by(Transaction.transaction_date.desc(), Transaction.id.desc()).offset(offset).limit(limit)).all()


@app.get("/api/ledger-analytics")
def ledger_analytics(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    # The charts display at most 120 months. Aggregate in the database so
    # rendering does not require downloading the full transaction history.
    today = datetime.now(timezone.utc).date()
    start = date(today.year - 10, today.month, 1)
    daily = db.execute(select(
        Transaction.transaction_date, Transaction.type, func.sum(Transaction.amount)
    ).where(
        Transaction.user_id == user.id, Transaction.deleted_at.is_(None),
        Transaction.status == "posted", Transaction.type.in_(["income", "expense"]),
        Transaction.transaction_date >= start, Transaction.transaction_date <= today,
    ).group_by(Transaction.transaction_date, Transaction.type)).all()
    month_start = today.replace(day=1)
    categories = db.execute(select(
        Transaction.category_id, func.sum(Transaction.amount)
    ).where(
        Transaction.user_id == user.id, Transaction.deleted_at.is_(None),
        Transaction.status == "posted", Transaction.type == "expense",
        Transaction.transaction_date >= month_start,
        Transaction.transaction_date <= today,
    ).group_by(Transaction.category_id)).all()
    return {
        "daily": [{"date": day, "type": kind, "amount": amount} for day, kind, amount in daily],
        "monthly_categories": [{"category_id": category, "amount": amount} for category, amount in categories],
    }


@app.post("/api/transactions", response_model=TransactionOutput, status_code=201)
def add_transaction(
    payload: TransactionInput,
    request: Request,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    idempotency_key = request.headers.get("Idempotency-Key")
    record = None
    if idempotency_key:
        if len(idempotency_key) > 200 or not idempotency_key.strip():
            raise HTTPException(status_code=400, detail="Invalid Idempotency-Key")
        key_hash = hashlib.sha256(idempotency_key.encode()).hexdigest()
        request_hash = hashlib.sha256(payload.model_dump_json().encode()).hexdigest()
        record = db.scalar(select(IdempotencyRecord).where(
            IdempotencyRecord.user_id == user.id, IdempotencyRecord.key_hash == key_hash
        ))
        if record:
            if record.request_hash and record.request_hash != request_hash:
                raise HTTPException(status_code=409, detail="Idempotency-Key was already used for a different transaction")
            if record.transaction_id is None:
                raise HTTPException(status_code=409, detail="A matching transaction request is still processing")
            existing = db.get(Transaction, record.transaction_id)
            if existing is not None:
                return existing
        else:
            record = IdempotencyRecord(user_id=user.id, key_hash=key_hash, request_hash=request_hash)
            db.add(record)
            try:
                db.commit()
            except IntegrityError:
                db.rollback()
                record = db.scalar(select(IdempotencyRecord).where(
                    IdempotencyRecord.user_id == user.id, IdempotencyRecord.key_hash == key_hash
                ))
                if record and record.request_hash != request_hash:
                    raise HTTPException(status_code=409, detail="Idempotency-Key was already used for a different transaction")
                if record and record.transaction_id:
                    return db.get(Transaction, record.transaction_id)
                raise HTTPException(status_code=409, detail="A matching transaction request is still processing")
    try:
        result = create_transaction(db, user, payload)
        if record:
            record.transaction_id = result.id
            db.commit()
    except Exception:
        db.rollback()
        if record:
            try:
                db.delete(record)
                db.commit()
            except Exception:
                db.rollback()
        raise
    publish_ledger_change(user.id)
    return result


@app.delete("/api/transactions/{transaction_id}", status_code=204)
def delete_transaction(transaction_id: int, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if transaction_id <= 0:
        raise HTTPException(status_code=404, detail="Transaction was not found")
    transaction = db.scalar(select(Transaction).where(
        Transaction.id == transaction_id,
        Transaction.user_id == user.id,
        Transaction.deleted_at.is_(None),
    ))
    if transaction is None:
        raise HTTPException(status_code=404, detail="Transaction was not found")
    old_value = {
        "amount": str(transaction.amount),
        "type": transaction.type,
        "description": transaction.description,
        "account_id": transaction.account_id,
        "destination_account_id": transaction.destination_account_id,
        "category_id": transaction.category_id,
        "transaction_date": transaction.transaction_date.isoformat(),
    }
    transaction.deleted_at = datetime.now(timezone.utc)
    db.add(AuditLog(
        user_id=user.id,
        action="transaction.deleted",
        entity_type="transaction",
        entity_id=transaction.id,
        old_value=json.dumps(old_value),
    ))
    try:
        db.commit()
    except Exception:
        db.rollback()
        raise
    publish_ledger_change(user.id)


@app.get("/api/summary", response_model=SummaryOutput)
def summary(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    accounts = db.scalars(select(Account).where(Account.user_id == user.id, Account.status == "active")).all()
    balances_map = get_account_balances(db, user.id, accounts)
    balances = [AccountBalanceSummary(account_id=account.id, balance=balances_map[account.id], currency=account.currency) for account in accounts]
    try:
        user_timezone = ZoneInfo(user.timezone)
    except ZoneInfoNotFoundError:
        user_timezone = timezone.utc
    today = datetime.now(user_timezone).date()
    month_start = today.replace(day=1)
    if month_start.month == 12:
        next_month_start = date(month_start.year + 1, 1, 1)
    else:
        next_month_start = date(month_start.year, month_start.month + 1, 1)
    totals = db.execute(select(
        Transaction.type,
        func.coalesce(func.sum(Transaction.amount), 0),
    ).where(
        Transaction.user_id == user.id,
        Transaction.deleted_at.is_(None),
        Transaction.status == "posted",
        Transaction.transaction_date >= month_start,
        Transaction.transaction_date < next_month_start,
        Transaction.type.in_(["income", "expense"]),
    ).group_by(Transaction.type)).all()
    monthly = {kind: Decimal(amount) if amount is not None else Decimal("0.00") for kind, amount in totals}
    return SummaryOutput(
        accounts=balances,
        account_balance=sum((item.balance for item in balances), Decimal("0.00")),
        monthly_income=monthly.get("income", Decimal("0.00")),
        monthly_expense=monthly.get("expense", Decimal("0.00")),
        month_start=month_start.isoformat(),
        as_of=datetime.now(timezone.utc).isoformat(),
    )
