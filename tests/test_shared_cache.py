import hashlib

import backend.shared_cache as shared_cache


def test_shared_rate_limit_uses_atomic_redis_window_and_hashed_key(monkeypatch):
    class FakeRedis:
        def __init__(self):
            self.calls = []
            self.result = 0

        def eval(self, *args):
            self.calls.append(args)
            return self.result

    client = FakeRedis()
    monkeypatch.setattr(shared_cache, "cache_client", lambda: client)

    assert shared_cache.shared_rate_limit_retry_after("192.0.2.1:user@example.com", 5, 900) == 0
    client.result = 12
    assert shared_cache.shared_rate_limit_retry_after("192.0.2.1:user@example.com", 5, 900) == 12

    script, key_count, redis_key, *_ = client.calls[0]
    assert "ZREMRANGEBYSCORE" in script
    assert key_count == 1
    assert redis_key == "finsight:rate:v1:" + hashlib.sha256(
        b"192.0.2.1:user@example.com"
    ).hexdigest()


def test_shared_rate_limit_reports_unconfigured_redis(monkeypatch):
    monkeypatch.setattr(shared_cache, "cache_client", lambda: None)
    assert shared_cache.shared_rate_limit_retry_after("client", 5, 900) is None
