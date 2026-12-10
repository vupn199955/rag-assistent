"""Standalone RabbitMQ test-message consumer; independent of FastAPI."""

import asyncio
import json
import logging
import os
import signal
from datetime import datetime
from uuid import UUID

import aio_pika
from aio_pika.abc import AbstractIncomingMessage

logger = logging.getLogger(__name__)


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


async def run_worker() -> None:
    url = os.environ.get("RABBITMQ_URL")
    if not url:
        raise RuntimeError("Set RABBITMQ_URL in the root .env")
    queue_name = os.environ.get("RABBITMQ_QUEUE", "test_queue")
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
            logger.info("Waiting for test messages on queue=%s", queue_name)
            await stop.wait()
            await queue.cancel(consumer_tag)
    finally:
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(signum)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    asyncio.run(run_worker())


if __name__ == "__main__":
    main()
