"""Consume RabbitMQ test messages and index uploaded PDFs outside FastAPI."""

import asyncio
import json
import logging
import os
import signal
from datetime import datetime
from urllib.error import HTTPError
from uuid import UUID

import aio_pika
from aio_pika.abc import AbstractIncomingMessage

from .ingestion import DocumentIngester, InvalidDocument, parse_upload_event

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


async def consume_message(message: AbstractIncomingMessage) -> None:
    try:
        data = parse_event(message.body)
    except (ValueError, UnicodeDecodeError):
        logger.warning("Rejecting malformed or unsupported test event")
        await message.reject(requeue=False)
        return
    logger.info("Consumed test message id=%s message=%s", data["id"], data["message"])
    await message.ack()


async def consume_upload(message: AbstractIncomingMessage, ingest: DocumentIngester) -> None:
    try:
        document = parse_upload_event(message.body)
    except ValueError:
        logger.warning("Dead-lettering malformed document upload event")
        await message.reject(requeue=False)
        return

    try:
        count = await asyncio.to_thread(ingest, document)
    except InvalidDocument as error:
        logger.warning("Dead-lettering upload documentId=%s reason=%s", document.id, error)
        await message.reject(requeue=False)
        return
    except Exception as error:
        deliveries = message.headers.get("x-delivery-count", 0)
        reason = f"Ollama HTTP {error.code}" if isinstance(error, HTTPError) else type(error).__name__
        logger.warning(
            "Upload processing failed documentId=%s delivery=%d error=%s",
            document.id,
            deliveries + 1,
            reason,
        )
        await asyncio.sleep(min(5 * 2 ** deliveries, 30))
        # basic.reject counts failed deliveries toward the quorum queue's limit.
        await message.reject(requeue=True)
        return

    if count:
        logger.info("Indexed PDF documentId=%s chunks=%d", document.id, count)
    else:
        logger.info("PDF already indexed documentId=%s", document.id)
    await message.ack()


async def run_worker() -> None:
    url = os.environ.get("RABBITMQ_URL")
    if not url:
        raise RuntimeError("Set RABBITMQ_URL in the root .env")
    queue_name = os.environ.get("RABBITMQ_QUEUE", "test_queue")
    if queue_name in (UPLOAD_QUEUE, UPLOAD_DEAD_QUEUE):
        raise RuntimeError("RABBITMQ_QUEUE must be different from the upload queues")
    ingester = DocumentIngester.from_environment()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    try:
        connection = await aio_pika.connect_robust(url, timeout=10)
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
            logger.info("Waiting for messages on queues=%s,%s", queue_name, UPLOAD_QUEUE)
            await stop.wait()
            await uploads.cancel(upload_tag)
            await queue.cancel(consumer_tag)
            await asyncio.gather(*active_uploads, return_exceptions=True)
    finally:
        ingester.engine.dispose()
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(signum)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    asyncio.run(run_worker())


if __name__ == "__main__":
    main()
