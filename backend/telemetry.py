"""Request timing, structured logs and optional OpenTelemetry spans."""

import json
import logging
import os
from collections import defaultdict, deque
from threading import Lock
from time import perf_counter

from opentelemetry import trace

logger = logging.getLogger("finsight.requests")
_samples = defaultdict(lambda: deque(maxlen=1000))
_lock = Lock()


def configure_tracing():
    endpoint = os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT")
    if not endpoint:
        return
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

    provider = TracerProvider(resource=Resource.create({"service.name": "finsight"}))
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
    trace.set_tracer_provider(provider)


def latency_snapshot():
    with _lock:
        snapshot = {route: sorted(values) for route, values in _samples.items() if values}
    return {
        route: {"samples": len(values), "p95_ms": round(values[max(0, (95 * len(values) + 99) // 100 - 1)], 2)}
        for route, values in snapshot.items()
    }


class RequestTelemetry:
    def __init__(self, app):
        self.app = app
        self.tracer = trace.get_tracer(__name__)

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            await self.app(scope, receive, send)
            return
        started = perf_counter()
        with self.tracer.start_as_current_span("api.request") as span:
            async def timed_send(message):
                if message["type"] == "http.response.start":
                    elapsed = (perf_counter() - started) * 1000
                    route = getattr(scope.get("route"), "path", "unmatched")
                    name = f'{scope["method"]} {route}'
                    span.update_name(name)
                    span.set_attribute("http.response.status_code", message["status"])
                    with _lock:
                        _samples[name].append(elapsed)
                    logger.info(json.dumps({"event": "api.request", "route": route,
                                            "method": scope["method"], "status": message["status"],
                                            "duration_ms": round(elapsed, 2)}))
                await send(message)
            await self.app(scope, receive, timed_send)
