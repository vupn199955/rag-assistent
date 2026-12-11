"""Process-local registries for HTTP and worker instrumentation."""

import time

from prometheus_client import (
    CollectorRegistry, Counter, Gauge, Histogram, PlatformCollector,
    ProcessCollector, GCCollector,
)


def process_registry() -> CollectorRegistry:
    registry = CollectorRegistry()
    ProcessCollector(registry=registry)
    PlatformCollector(registry=registry)
    GCCollector(registry=registry)
    Gauge("app_start_time_seconds", "Process metrics initialization time", registry=registry).set(time.time())
    return registry


class HttpMetrics:
    def __init__(self) -> None:
        self.registry = process_registry()
        labels = ["method", "route", "status"]
        self.requests = Counter("http_requests_total", "Completed HTTP requests", labels, registry=self.registry)
        self.duration = Histogram(
            "http_request_duration_seconds", "HTTP response duration", labels,
            buckets=(.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10), registry=self.registry,
        )


class WorkerMetrics:
    def __init__(self) -> None:
        self.registry = process_registry()
        self.connected = Gauge("worker_consumer_connected", "RabbitMQ connection and both consumers ready", registry=self.registry)
        self.active = Gauge("worker_ingestion_active", "Ingestion attempts currently executing", registry=self.registry)
        self.results = Counter("worker_ingestion_attempts_total", "Ingestion attempt results before delivery settlement", ["outcome"], registry=self.registry)
        self.duration = Histogram("worker_ingestion_duration_seconds", "Ingestion execution duration, excluding retry backoff", buckets=(.1, .5, 1, 5, 10, 30, 60, 120, 300, 600), registry=self.registry)
        self.chunks = Counter("worker_indexed_chunks_total", "Newly indexed chunks", registry=self.registry)
        self.deliveries = Counter("worker_delivery_settlements_total", "Delivery settlement attempts", ["queue", "action", "outcome"], registry=self.registry)


worker_metrics = WorkerMetrics()
