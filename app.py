"""ASGI entry point for hosting platforms that import ``app:app``."""

from backend.main import app

__all__ = ["app"]
