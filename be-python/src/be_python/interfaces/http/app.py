"""HTTP application and routes."""

import time
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from prometheus_client import CONTENT_TYPE_LATEST, generate_latest
from starlette.responses import Response
from starlette.types import ASGIApp, Receive, Scope, Send, Message

from be_python.interfaces.metrics import HttpMetrics
from be_python.interfaces.http.chat import router as chat_router


class MetricsMiddleware:
    def __init__(self, app: ASGIApp, metrics: HttpMetrics) -> None:
        self.app = app
        self.metrics = metrics

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] == "/metrics":
            await self.app(scope, receive, send)
            return
        start = time.perf_counter()
        status = 500

        async def send_response(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, send_response)
        finally:
            route = getattr(scope.get("route"), "path", "unmatched")
            method = scope["method"] if scope["method"] in {"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"} else "OTHER"
            labels = (method, route, str(status))
            self.metrics.requests.labels(*labels).inc()
            self.metrics.duration.labels(*labels).observe(time.perf_counter() - start)


metrics = HttpMetrics()


@asynccontextmanager
async def lifespan(application: FastAPI):
    chat_logger = logging.getLogger("be_python.chat")
    chat_logger.setLevel(logging.INFO)
    if not chat_logger.handlers:
        handler = logging.StreamHandler()
        handler.setFormatter(logging.Formatter("%(message)s"))
        chat_logger.addHandler(handler)
    chat_logger.propagate = False
    application.state.http_metrics = metrics
    application.state.chat_runtime = None
    try:
        yield
    finally:
        runtime = application.state.chat_runtime
        if runtime is not None:
            await runtime.close()
        application.state.chat_runtime = None


app = FastAPI(title="RAG Assistant API", lifespan=lifespan)
app.add_middleware(MetricsMiddleware, metrics=metrics)
app.include_router(chat_router)


@app.get("/metrics", include_in_schema=False)
def prometheus_metrics() -> Response:
    return Response(generate_latest(metrics.registry), headers={"Content-Type": CONTENT_TYPE_LATEST, "Cache-Control": "no-store"})


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}
