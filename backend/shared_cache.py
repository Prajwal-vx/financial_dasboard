"""Optional Redis cache for public market data. The database remains authoritative."""

import hashlib
import json
import logging
import os
import secrets
from functools import lru_cache
from time import time

import redis

logger = logging.getLogger(__name__)

_RATE_LIMIT_SCRIPT = """
local key = KEYS[1]
local now = tonumber(ARGV[1])
local cutoff = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local ttl = tonumber(ARGV[5])
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= limit then
    local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
    return math.max(1, math.ceil((tonumber(oldest[2]) + ttl - now) / 1000))
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, ttl)
return 0
"""


class RateLimitStoreUnavailable(Exception):
    """The configured Redis rate-limit store could not be reached."""


@lru_cache(maxsize=1)
def cache_client():
    url = os.getenv("REDIS_URL")
    if not url:
        return None
    return redis.Redis.from_url(url, socket_connect_timeout=0.3, socket_timeout=0.3)


def shared_rate_limit_retry_after(key, limit, window_seconds):
    """Return None without Redis, 0 when allowed, or seconds to wait when limited."""
    client = cache_client()
    if client is None:
        return None

    now_ms = int(time() * 1000)
    window_ms = window_seconds * 1000
    redis_key = "finsight:rate:v1:" + hashlib.sha256(key.encode()).hexdigest()
    try:
        retry_after = client.eval(
            _RATE_LIMIT_SCRIPT,
            1,
            redis_key,
            now_ms,
            now_ms - window_ms,
            limit,
            f"{now_ms}:{secrets.token_urlsafe(12)}",
            window_ms,
        )
    except redis.exceptions.RedisError as error:
        raise RateLimitStoreUnavailable from error
    return max(0, int(retry_after))


def get_market_cache():
    try:
        client = cache_client()
        value = client.get("finsight:market:v1") if client else None
        return json.loads(value) if value else None
    except Exception:
        logger.warning("Market cache read unavailable", exc_info=True)
        return None


def set_market_cache(assets, ttl):
    try:
        client = cache_client()
        if client:
            client.setex("finsight:market:v1", ttl, json.dumps(assets))
    except Exception:
        logger.warning("Market cache write unavailable", exc_info=True)
