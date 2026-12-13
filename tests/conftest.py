import pytest

import backend.main as backend_main


@pytest.fixture(autouse=True)
def prevent_external_password_api_calls(monkeypatch):
    monkeypatch.setattr(backend_main, "_password_is_compromised", lambda _password: False)
