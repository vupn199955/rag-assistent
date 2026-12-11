"""Consume RabbitMQ test messages and index uploaded PDFs outside FastAPI."""

import asyncio
import json
import logging
import os
import signal

from datetime import datetime
from urllib.error import HTTPError, URLError
from uuid import UUID

import aio_pika
from prometheus_client import start_http_server
from aio_pika.abc import AbstractIncomingMessage

from be_python.application.ingestion import DocumentIngester
from be_python.composition import create_ingester
from be_python.domain.documents import InvalidDocument
from be_python.interfaces.messaging.events import parse_upload_event
from be_python.interfaces.metrics import worker_metrics

logger = logging.getLogger(__name__)
UPLOAD_QUEUE = "document_uploads"
UPLOAD_DEAD_QUEUE = f"{UPLOAD_QUEUE}.dead"
UPLOAD_QUEUE_ARGUMENTS = {
    "x-queue-type": "quorum",
    "x-delivery-limit": 5,
    "x-dead-letter-exchange": "",
    "x-dead-letter-routing-key": UPLOAD_DEAD_QUEUE,
}


def parse_event(body: bytes) -> dict[str, str]:
    event = json.loads(body)
    if not isinstance(event, dict) or event.get("pattern") != "test.message":
        raise ValueError("Unsupported event pattern")
    data = event.get("data")
    if not isinstance(data, dict):
        raise ValueError("Missing event data")
    if not all(isinstance(data.get(key), str) for key in ("id", "message", "createdAt")):
        raise ValueError("Invalid event fields")
    UUID(data["id"])
    if not data["message"].strip() or len(data["message"]) > 4096:
        raise ValueError("Invalid message text")
    if datetime.fromisoformat(data["createdAt"].replace("Z", "+00:00")).utcoffset() is None:
        raise ValueError("Timestamp must include a timezone")
    return data


async def settle(message: AbstractIncomingMessage, queue: str, action: str) -> None:
    try:
        if action == "ack":
            await message.ack()
        else:
            await message.reject(requeue=action == "retry")
    except Exception:
        worker_metrics.deliveries.labels(queue, action, "error").inc()
        raise
    worker_metrics.deliveries.labels(queue, action, "success").inc()


async def consume_message(message: AbstractIncomingMessage) -> None:
    try:
        data = parse_event(message.body)
    except (ValueError, UnicodeDecodeError):
        logger.warning("Rejecting malformed or unsupported test event")
        await settle(message, os.environ.get("RABBITMQ_QUEUE", "test_queue"), "reject")
        return
    logger.info("Consumed test message id=%s message=%s", data["id"], data["message"])
    await settle(message, os.environ.get("RABBITMQ_QUEUE", "test_queue"), "ack")


async def consume_upload(message: AbstractIncomingMessage, ingest: DocumentIngester) -> None:
    try:
        document = parse_upload_event(message.body)
    except ValueError:
        worker_metrics.results.labels("malformed").inc()
        logger.warning("Dead-lettering malformed document upload event")
        await settle(message, UPLOAD_QUEUE, "reject")
        return

    try:
        with worker_metrics.active.track_inprogress(), worker_metrics.duration.time():
            count = await asyncio.to_thread(ingest, document)
    except InvalidDocument as error:
        worker_metrics.results.labels("invalid").inc()
        logger.warning("Dead-lettering upload documentId=%s reason=%s", document.id, error)
        await settle(message, UPLOAD_QUEUE, "reject")
        return
    except Exception as error:
        worker_metrics.results.labels("error").inc()
        deliveries = message.headers.get("x-delivery-count", 0)
        if isinstance(error, HTTPError):
            reason = f"Ollama HTTP {error.code}"
        elif isinstance(error, URLError):
            reason = f"URLError: {error.reason}"
        else:
            reason = type(error).__name__
        logger.warning(
            "Upload processing failed documentId=%s delivery=%d error=%s",
            document.id,
            deliveries + 1,
            reason,
        )
        await asyncio.sleep(min(5 * 2 ** deliveries, 30))
        # basic.reject counts failed deliveries toward the quorum queue's limit.
        await settle(message, UPLOAD_QUEUE, "retry")
        return

    worker_metrics.results.labels("indexed" if count else "duplicate").inc()
    worker_metrics.chunks.inc(count)
    if count:
        logger.info("Indexed PDF documentId=%s chunks=%d", document.id, count)
    else:
        logger.info("PDF already indexed documentId=%s", document.id)
    await settle(message, UPLOAD_QUEUE, "ack")


async def run_worker() -> None:
    url = os.environ.get("RABBITMQ_URL")
    if not url:
        raise RuntimeError("Set RABBITMQ_URL in the root .env")
    queue_name = os.environ.get("RABBITMQ_QUEUE", "test_queue")
    if queue_name in (UPLOAD_QUEUE, UPLOAD_DEAD_QUEUE):
        raise RuntimeError("RABBITMQ_QUEUE must be different from the upload queues")
    ingester, repository = create_ingester()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    metrics_server = None
    try:
        metrics_server, metrics_thread = start_http_server(
            int(os.environ.get("WORKER_METRICS_PORT", "8001")),
            addr="0.0.0.0", registry=worker_metrics.registry,
        )
        connection = await aio_pika.connect_robust(url, timeout=10)
        def disconnected(*_args) -> None:
            worker_metrics.connected.set(0)

        async def reconnected(*_args) -> None:
            # RobustConnection invokes this after restoring channels and consumers.
            worker_metrics.connected.set(1)

        connection.close_callbacks.add(disconnected)
        connection.reconnect_callbacks.add(reconnected)
        async with connection:
            channel = await connection.channel()
            await channel.set_qos(prefetch_count=1)
            queue = await channel.declare_queue(queue_name, durable=True, auto_delete=False)
            consumer_tag = await queue.consume(consume_message)

            upload_channel = await connection.channel()
            await upload_channel.set_qos(prefetch_count=1)
            await upload_channel.declare_queue(UPLOAD_DEAD_QUEUE, durable=True)
            uploads = await upload_channel.declare_queue(
                UPLOAD_QUEUE, durable=True, arguments=UPLOAD_QUEUE_ARGUMENTS
            )
            active_uploads = set()
            processing = asyncio.Lock()

            async def on_upload(message: AbstractIncomingMessage) -> None:
                task = asyncio.current_task()
                active_uploads.add(task)
                try:
                    async with processing:
                        await consume_upload(message, ingester)
                finally:
                    active_uploads.discard(task)

            upload_tag = await uploads.consume(on_upload)
            worker_metrics.connected.set(1)
            logger.info("Waiting for messages on queues=%s,%s", queue_name, UPLOAD_QUEUE)
            await stop.wait()
            worker_metrics.connected.set(0)
            await uploads.cancel(upload_tag)
            await queue.cancel(consumer_tag)
            await asyncio.gather(*active_uploads, return_exceptions=True)
    finally:
        worker_metrics.connected.set(0)
        if metrics_server is not None:
            await asyncio.to_thread(metrics_server.shutdown)
            metrics_server.server_close()
            await asyncio.to_thread(metrics_thread.join)
        repository.engine.dispose()
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(signum)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    asyncio.run(run_worker())


if __name__ == "__main__":
    main()
