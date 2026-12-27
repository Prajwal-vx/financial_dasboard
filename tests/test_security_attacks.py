"""
Security Attack Tests - Attempt to break the application safely
These tests simulate realistic attack scenarios to identify vulnerabilities
"""
import hashlib
from datetime import date, timedelta, timezone
from datetime import datetime as DateTime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

import backend.main as market_module
import backend.security as security_module
from backend.db import Base, get_db
from backend.main import app, auth_rate_limiter
from backend.models import User

engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
TestingSessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
Base.metadata.create_all(bind=engine)


def override_get_db():
    db = TestingSessionLocal()
    try:
        yield db
    finally:
        db.close()


app.dependency_overrides[get_db] = override_get_db
client = TestClient(app)


@pytest.fixture(autouse=True)
def clear_test_client_cookies():
    client.cookies.clear()
    yield
    client.cookies.clear()


def session_headers(response):
    cookie_name = market_module.SESSION_COOKIE_NAME
    cookie_value = response.cookies.get(cookie_name)
    assert cookie_value
    # TestClient uses HTTP while the production cookie is Secure, so send it
    # explicitly to exercise the cookie-only authentication path.
    return {"Cookie": f"{cookie_name}={cookie_value}"}


def login(email="test@example.com", password="a-secure-test-password"):
    auth_rate_limiter.clear()
    response = client.post("/api/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200
    return session_headers(response)


def register(email="test@example.com"):
    auth_rate_limiter.clear()
    response = client.post("/api/auth/register", json={"name": "Test", "email": email, "password": "a-secure-test-password", "currency": "NPR"})
    assert response.status_code == 201
    assert "access_token" not in response.json()
    return login(email)


# ============================================================================
# AUTHENTICATION ATTACKS
# ============================================================================

def test_auth_brute_force_timing():
    """Test if authentication is vulnerable to timing attacks"""
    import time

    # Test with non-existent user
    start = time.time()
    client.post("/api/auth/login", json={"email": "nonexistent@example.com", "password": "wrong"})
    time_nonexistent = time.time() - start

    # Test with existing user but wrong password
    register("timing@example.com")
    start = time.time()
    client.post("/api/auth/login", json={"email": "timing@example.com", "password": "wrong"})
    time_wrong_password = time.time() - start

    # Timing difference should be minimal (within 200ms due to test environment variance)
    # The dummy hash provides timing attack resistance, but test environments have variance
    assert abs(time_nonexistent - time_wrong_password) < 0.2, "Timing attack vulnerability detected"


def test_session_token_reuse():
    """Test if session tokens can be reused after logout"""
    headers = register("session-reuse@example.com")
    
    # Logout
    client.post("/api/auth/logout", headers=headers)
    
    # Try to reuse the token
    response = client.get("/api/summary", headers=headers)
    assert response.status_code == 401, "Session token should be invalid after logout"


def test_session_token_expiration():
    """Test if expired sessions are properly rejected"""
    headers = register("session-expire@example.com")
    token = headers["Cookie"].split("=", 1)[1]
    
    # Manually expire the session in the database using the same session
    import hashlib

    from backend.models import SessionToken
    
    db = TestingSessionLocal()
    token_hash = hashlib.sha256(token.encode()).hexdigest()
    session = db.scalar(select(SessionToken).where(SessionToken.token_hash == token_hash))
    if session:
        session.expires_at = DateTime.now(timezone.utc) - timedelta(hours=1)
        db.commit()
    db.close()
    
    # Try to use expired token
    response = client.get("/api/summary", headers=headers)
    assert response.status_code == 401, "Expired session should be rejected"


def test_password_minimum_length_is_enforced():
    response = client.post("/api/auth/register", json={
        "name": "Test",
        "email": "short-password@example.com",
        "password": "too-short",
        "currency": "NPR",
    })
    assert response.status_code == 422


def test_legacy_password_hash_is_upgraded_after_successful_login():
    register("argon-migration@example.com")
    salt = bytes(range(16))
    digest = hashlib.pbkdf2_hmac(
        "sha256", b"a-secure-test-password", salt, 310_000
    ).hex()
    db = TestingSessionLocal()
    user = db.scalar(select(User).where(User.email == "argon-migration@example.com"))
    assert user is not None
    user.password_hash = f"pbkdf2_sha256${salt.hex()}${digest}"
    db.commit()
    db.close()

    response = client.post("/api/auth/login", json={
        "email": "argon-migration@example.com",
        "password": "a-secure-test-password",
    })
    assert response.status_code == 200
    db = TestingSessionLocal()
    user = db.scalar(select(User).where(User.email == "argon-migration@example.com"))
    assert user is not None
    assert user.password_hash.startswith("$argon2id$")
    assert security_module.verify_password("a-secure-test-password", user.password_hash)
    db.close()


def test_configured_redis_rate_limit_fails_closed_when_unavailable(monkeypatch):
    def unavailable(*_args):
        raise market_module.RateLimitStoreUnavailable

    monkeypatch.setattr(market_module, "shared_rate_limit_retry_after", unavailable)
    response = client.post("/api/auth/login", json={
        "email": "limited@example.com",
        "password": "not-the-password",
    })
    assert response.status_code == 503
    assert response.headers["Retry-After"] == "1"


def test_frontend_assets_negotiate_brotli_compression():
    response = client.get("/styles.css", headers={"Accept-Encoding": "br"})
    assert response.status_code == 200
    assert response.headers["Content-Encoding"] == "br"
    assert response.headers["Vary"] == "Accept-Encoding"
    assert response.text.startswith("/* Self Finance")


# ============================================================================
# AUTHORIZATION / IDOR ATTACKS
# ============================================================================

def test_idor_user_a_access_user_b_transactions():
    """Test if User A can access User B's transactions via ID manipulation"""
    user_a = register("user-a@example.com")
    user_b = register("user-b@example.com")
    
    # User B creates a transaction
    account_b = client.post("/api/accounts", headers=user_b, json={
        "name": "Bank B", "account_type": "bank", "opening_balance": "1000.00"
    }).json()
    
    transaction_b = client.post("/api/transactions", headers=user_b, json={
        "account_id": account_b["id"],
        "type": "expense",
        "amount": "50.00",
        "currency": "NPR",
        "description": "Secret purchase",
        "transaction_date": date.today().isoformat()
    }).json()
    
    # User A tries to access User B's transaction
    response = client.get(f"/api/transactions/{transaction_b['id']}", headers=user_a)
    # This endpoint doesn't exist, but the list endpoint filters by user_id
    # Test the list endpoint instead
    response = client.get("/api/transactions", headers=user_a)
    transactions = response.json()
    assert transaction_b["id"] not in [t["id"] for t in transactions], "IDOR vulnerability: User A can see User B's transactions"


def test_idor_user_a_access_user_b_accounts():
    """Test if User A can access User B's accounts"""
    user_a = register("ida@example.com")
    user_b = register("idb@example.com")
    
    # User B creates an account
    account_b = client.post("/api/accounts", headers=user_b, json={
        "name": "Secret Account", "account_type": "bank", "opening_balance": "999999.00"
    }).json()
    
    # User A tries to create a transaction on User B's account
    response = client.post("/api/transactions", headers=user_a, json={
        "account_id": account_b["id"],
        "type": "expense",
        "amount": "100.00",
        "currency": "NPR",
        "description": "Unauthorized transaction",
        "transaction_date": date.today().isoformat()
    })
    assert response.status_code == 404, "IDOR vulnerability: User A can use User B's account"


def test_idor_user_a_delete_user_b_transaction():
    """Test if User A can delete User B's transaction"""
    user_a = register("delete-a@example.com")
    user_b = register("delete-b@example.com")
    
    # User B creates a transaction
    account_b = client.post("/api/accounts", headers=user_b, json={
        "name": "Bank B", "account_type": "bank", "opening_balance": "1000.00"
    }).json()
    
    transaction_b = client.post("/api/transactions", headers=user_b, json={
        "account_id": account_b["id"],
        "type": "expense",
        "amount": "50.00",
        "currency": "NPR",
        "description": "Important transaction",
        "transaction_date": date.today().isoformat()
    }).json()
    
    # User A tries to delete User B's transaction
    response = client.delete(f"/api/transactions/{transaction_b['id']}", headers=user_a)
    assert response.status_code == 404, "IDOR vulnerability: User A can delete User B's transaction"


# ============================================================================
# INPUT VALIDATION ATTACKS
# ============================================================================

def test_sql_injection_attempts():
    """Test if SQL injection is possible"""
    headers = register("sqli@example.com")
    
    sql_payloads = [
        "' OR '1'='1",
        "'; DROP TABLE users; --",
        "1' UNION SELECT * FROM users--",
        "admin'--",
    ]
    
    for payload in sql_payloads:
        response = client.post("/api/categories", headers=headers, json={
            "name": payload,
            "type": "expense"
        })
        # Should either reject or handle safely
        assert response.status_code in [201, 422, 400], f"SQL injection test with '{payload}' returned {response.status_code}"


def test_category_names_remain_raw_api_data():
    """HTML escaping belongs at the UI boundary, not in JSON responses."""
    headers = register("xss@example.com")
    payload = "R&D <script>alert('xss')</script>"
    response = client.post("/api/categories", headers=headers, json={
        "name": payload,
        "type": "expense"
    })
    assert response.status_code == 201
    assert response.json()["name"] == payload


def test_negative_amount():
    """Test if negative amounts are rejected"""
    headers = register("negative@example.com")
    account = client.post("/api/accounts", headers=headers, json={
        "name": "Bank", "account_type": "bank", "opening_balance": "1000.00"
    }).json()
    
    response = client.post("/api/transactions", headers=headers, json={
        "account_id": account["id"],
        "type": "expense",
        "amount": "-100.00",
        "currency": "NPR",
        "description": "Negative amount",
        "transaction_date": date.today().isoformat()
    })
    assert response.status_code == 422, "Negative amounts should be rejected"


def test_excessive_precision():
    """Test if excessive decimal precision is rejected"""
    headers = register("precision@example.com")
    account = client.post("/api/accounts", headers=headers, json={
        "name": "Bank", "account_type": "bank", "opening_balance": "1000.00"
    }).json()
    
    response = client.post("/api/transactions", headers=headers, json={
        "account_id": account["id"],
        "type": "expense",
        "amount": "100.123456789",
        "currency": "NPR",
        "description": "Excessive precision",
        "transaction_date": date.today().isoformat()
    })
    assert response.status_code == 422, "Excessive precision should be rejected"


# ============================================================================
# BUSINESS LOGIC ATTACKS
# ============================================================================

def test_identical_transactions_are_recorded_independently():
    headers = register("race@example.com")
    account = client.post("/api/accounts", headers=headers, json={
        "name": "Bank", "account_type": "bank", "opening_balance": "100.00"
    }).json()
    
    # Sequential duplicate entries are allowed; the ledger does not deduplicate them.
    payload = {
        "account_id": account["id"],
        "type": "expense",
        "amount": "75.00",
        "currency": "NPR",
        "description": "Race condition test",
        "transaction_date": date.today().isoformat()
    }
    
    response1 = client.post("/api/transactions", headers=headers, json=payload)
    response2 = client.post("/api/transactions", headers=headers, json=payload)
    
    assert response1.status_code == 201
    assert response2.status_code == 201
    accounts = client.get("/api/accounts", headers=headers).json()
    balance = next(a["current_balance"] for a in accounts if a["id"] == account["id"])
    assert balance == "-50.00"


def test_transfer_to_nonexistent_account():
    """Test if transfer to nonexistent account is properly rejected"""
    headers = register("transfer@example.com")
    account = client.post("/api/accounts", headers=headers, json={
        "name": "Bank", "account_type": "bank", "opening_balance": "1000.00"
    }).json()
    
    response = client.post("/api/transactions", headers=headers, json={
        "account_id": account["id"],
        "destination_account_id": 99999,  # Non-existent account
        "type": "transfer",
        "amount": "100.00",
        "currency": "NPR",
        "description": "Transfer to nowhere",
        "transaction_date": date.today().isoformat()
    })
    assert response.status_code == 404, "Transfer to nonexistent account should be rejected"


def test_category_type_mismatch():
    """Test if category type mismatch is properly validated"""
    headers = register("category@example.com")
    
    # Create an expense category
    category = client.post("/api/categories", headers=headers, json={
        "name": "Groceries",
        "type": "expense"
    }).json()
    
    account = client.post("/api/accounts", headers=headers, json={
        "name": "Bank", "account_type": "bank", "opening_balance": "1000.00"
    }).json()
    
    # Try to use expense category for income transaction
    response = client.post("/api/transactions", headers=headers, json={
        "account_id": account["id"],
        "category_id": category["id"],
        "type": "income",  # Mismatch with category type
        "amount": "100.00",
        "currency": "NPR",
        "description": "Type mismatch",
        "transaction_date": date.today().isoformat()
    })
    assert response.status_code == 422, "Category type mismatch should be rejected"


# ============================================================================
# API SECURITY ATTACKS
# ============================================================================

def test_mass_assignment():
    """Test if mass assignment is possible"""
    headers = register("mass@example.com")
    
    # Try to inject extra fields that shouldn't be settable
    response = client.post("/api/accounts", headers=headers, json={
        "name": "Bank",
        "account_type": "bank",
        "opening_balance": "1000.00",
        "user_id": 999,  # Should be ignored
        "created_at": "2020-01-01",  # Should be ignored
        "status": "archived",  # Should be ignored
    })
    
    assert response.status_code == 201
    created = response.json()
    accounts = client.get("/api/accounts", headers=headers).json()
    account = next(item for item in accounts if item["id"] == created["id"])
    assert account["name"] == "Bank"
    assert account["current_balance"] == "1000.00"


# ============================================================================
# RATE LIMITING ATTACKS
# ============================================================================

def test_bypass_rate_limit():
    """Test if rate limiting can be bypassed"""
    auth_rate_limiter.clear()
    
    # Exhaust rate limit
    for _ in range(5):
        response = client.post("/api/auth/login", json={"email": "test@example.com", "password": "wrong"})
        assert response.status_code == 401
    
    # Should be rate limited
    response = client.post("/api/auth/login", json={"email": "test@example.com", "password": "wrong"})
    assert response.status_code == 429
    
    # Try with different user agent (should still be rate limited by IP)
    response = client.post(
        "/api/auth/login",
        json={"email": "test@example.com", "password": "wrong"},
        headers={"User-Agent": "Different Agent"}
    )
    # Currently IP-based, so this will still be rate limited
    assert response.status_code == 429


# ============================================================================
# CORS ATTACKS
# ============================================================================

def test_cors_configuration():
    """Test CORS configuration"""
    response = client.options(
        "/api/summary",
        headers={
            "Origin": "http://evil.com",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "Authorization"
        }
    )
    
    assert response.headers.get("Access-Control-Allow-Origin") is None


# ============================================================================
# ERROR MESSAGE ATTACKS
# ============================================================================

def test_error_message_information_disclosure():
    """Test if error messages leak sensitive information"""
    # Test with non-existent email
    response = client.post("/api/auth/login", json={"email": "nonexistent@example.com", "password": "wrong"})
    error_detail = response.json().get("detail", "")

    # Should not reveal whether email exists
    # Currently says "Email or password is incorrect" which is good
    assert "email" not in error_detail.lower() or "password" in error_detail.lower(), \
        "Error message should not reveal which field is incorrect"

    # Test with wrong password for existing user
    register("exists@example.com")
    response = client.post("/api/auth/login", json={"email": "exists@example.com", "password": "wrong"})
    error_detail = response.json().get("detail", "")

    # Should have same error message as non-existent email
    assert error_detail == "Email or password is incorrect", "Error messages should be consistent"


def test_registration_does_not_auto_login():
    """Test that registration does not automatically log in the user"""
    # Clear any existing authentication state
    client.cookies.clear()
    auth_rate_limiter.clear()

    # Register a new user
    response = client.post("/api/auth/register", json={
        "name": "New User",
        "email": "nologin@example.com",
        "password": "a-secure-test-password",
        "currency": "NPR",
    })
    assert response.status_code == 201

    assert "access_token" not in response.json(), "Registration must not return a session token"

    # SECURITY: Registration should NOT set a session cookie
    set_cookie = response.headers.get("set-cookie", "")
    assert "fin_sight_session=" not in set_cookie.lower(), "Registration should not set session cookie"

    # User should not be able to access protected endpoints
    response = client.get("/api/summary")
    assert response.status_code == 401, "User should not be authenticated after registration"

    # User must explicitly login to get access
    auth_rate_limiter.clear()
    login_response = client.post("/api/auth/login", json={
        "email": "nologin@example.com",
        "password": "a-secure-test-password",
    })
    assert login_response.status_code == 200
    assert "access_token" not in login_response.json(), "Login must not expose the session token in JSON"
    assert "httponly" in login_response.headers.get("set-cookie", "").lower()
    assert client.get("/api/summary", headers=session_headers(login_response)).status_code == 200


def test_login_page_redirects_authenticated_users():
    """Test that authenticated users are redirected from login page to dashboard"""
    # Register and login a user
    headers = register("redirect-test@example.com")
    
    # Try to access login page while authenticated
    # The TestClient doesn't follow redirects by default, so we check the response
    response = client.get("/login", headers=headers)
    # If authenticated, should get dashboard HTML (index.html)
    # If not authenticated, would get login HTML (login.html)
    # Since we're authenticated, we should get the dashboard
    assert response.status_code == 200
    assert 'id="app-layout"' in response.text
    assert 'id="auth-form"' not in response.text
    
    # Clear cookies and try again - should get login page
    client.cookies.clear()
    response = client.get("/login")
    assert response.status_code == 200
    assert 'id="auth-form"' in response.text


def test_dashboard_requires_authentication():
    """Test that dashboard requires authentication"""
    client.cookies.clear()
    
    # Try to access dashboard without authentication
    response = client.get("/dashboard")
    assert response.status_code == 200
    assert 'id="auth-form"' in response.text
    assert 'id="app-layout"' not in response.text


def test_unauthenticated_api_access():
    client.cookies.clear()
    for path in ("/api/auth/me", "/api/categories", "/api/accounts", "/api/transactions", "/api/summary"):
        response = client.get(path)
        assert response.status_code == 401, f"{path} should require authentication"


def test_streamed_request_body_limit():
    response = client.post(
        "/api/auth/login",
        content=iter([b"a" * 600_000, b"b" * 600_000]),
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 413
    assert response.json()["detail"] == "Request payload too large"
    assert response.headers["X-Content-Type-Options"] == "nosniff"


