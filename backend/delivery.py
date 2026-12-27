"""Compressed, revalidated delivery for versionless frontend assets."""

import gzip
import hashlib
from functools import lru_cache
from pathlib import Path

from fastapi import Request, Response

try:
    import brotli
except ImportError:
    brotli = None


def preferred_encoding(header: str) -> str:
    qualities = {}
    for item in header.lower().split(","):
        parts = [part.strip() for part in item.split(";")]
        quality = 1.0
        for part in parts[1:]:
            if part.startswith("q="):
                try:
                    quality = max(0.0, min(1.0, float(part[2:])))
                except ValueError:
                    quality = 0.0
        qualities[parts[0]] = quality
    choices = ["br", "gzip"] if brotli else ["gzip"]
    best = max(choices, key=lambda name: qualities.get(name, qualities.get("*", 0)))
    return best if qualities.get(best, qualities.get("*", 0)) > 0 else "identity"


@lru_cache(maxsize=64)
def asset_bytes(path: str, modified: int, encoding: str) -> tuple[bytes, str]:
    content = Path(path).read_bytes()
    if encoding == "br" and brotli:
        content = brotli.compress(content, quality=5)
    elif encoding == "gzip":
        content = gzip.compress(content, mtime=0)
    return content, '"' + hashlib.sha256(content).hexdigest() + '"'


def deliver_asset(request: Request, path: Path, media_type: str) -> Response:
    encoding = preferred_encoding(request.headers.get("accept-encoding", ""))
    content, etag = asset_bytes(str(path), path.stat().st_mtime_ns, encoding)
    headers = {"Vary": "Accept-Encoding", "ETag": etag, "Cache-Control": "public, max-age=300"}
    if encoding != "identity":
        headers["Content-Encoding"] = encoding
    if request.headers.get("if-none-match") == etag:
        return Response(status_code=304, headers=headers)
    return Response(content=content, media_type=media_type, headers=headers)
