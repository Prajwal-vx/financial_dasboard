import pytest

import backend.main as backend_main


@pytest.fixture(autouse=True)
def prevent_external_password_api_calls(monkeypatch):
    monkeypatch.setattr(backend_main, "_password_is_compromised", lambda _password: False)


@pytest.fixture(autouse=True)
def reset_process_rate_limit_windows():
    backend_main.api_rate_limiter.clear()
    yield
    backend_main.api_rate_limiter.clear()


@pytest.fixture(autouse=True)
def isolate_module_database_override(request):
    module = request.module
    app = getattr(module, "app", None)
    get_db = getattr(module, "get_db", None)
    override_get_db = getattr(module, "override_get_db", None)
    if app is None or get_db is None or override_get_db is None:
        yield
        return

    previous_override = app.dependency_overrides.get(get_db)
    app.dependency_overrides[get_db] = override_get_db
    try:
        yield
    finally:
        if previous_override is None:
            app.dependency_overrides.pop(get_db, None)
        else:
            app.dependency_overrides[get_db] = previous_override
