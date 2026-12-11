import json
import unittest
from unittest.mock import AsyncMock

from be_python.interfaces.messaging.consumer import consume_message, parse_event


DATA = {
    "id": "86e262cc-39bc-4caf-a42a-2e6ce313b3c9",
    "message": "Hello from NestJS",
    "createdAt": "2026-12-10T12:00:00.000Z",
}


def event(data=None):
    return json.dumps({"pattern": "test.message", "data": DATA if data is None else data}).encode()


class ParsingTests(unittest.TestCase):
    def test_nest_event(self):
        self.assertEqual(parse_event(event()), DATA)

    def test_rejects_invalid_events(self):
        for body in [b"broken json", b"[]", b"null", b'{}', b'\xff',
                     event({**DATA, "id": "bad"}), event({**DATA, "message": " "}),
                     event({**DATA, "message": "x" * 4097}),
                     event({**DATA, "createdAt": "2026-12-10T12:00:00"}),
                     event({**DATA, "message": 123})]:
            with self.subTest(body=body[:100]), self.assertRaises((ValueError, UnicodeDecodeError)):
                parse_event(body)


class ConsumerTests(unittest.IsolatedAsyncioTestCase):
    async def test_logs_then_acknowledges(self):
        message = AsyncMock(body=event())
        with self.assertLogs("be_python.interfaces.messaging.consumer", level="INFO") as logs:
            await consume_message(message)
        self.assertIn(DATA["id"], logs.output[0])
        self.assertIn(DATA["message"], logs.output[0])
        message.ack.assert_awaited_once_with()
        message.reject.assert_not_awaited()

    async def test_rejects_without_requeue(self):
        message = AsyncMock(body=b"malformed")
        with self.assertLogs("be_python.interfaces.messaging.consumer", level="WARNING"):
            await consume_message(message)
        message.reject.assert_awaited_once_with(requeue=False)
        message.ack.assert_not_awaited()

    async def test_failed_ack_is_not_treated_as_success(self):
        message = AsyncMock(body=event())
        message.ack.side_effect = ConnectionError("Disconnected")
        with self.assertRaises(ConnectionError):
            await consume_message(message)
        message.reject.assert_not_awaited()
