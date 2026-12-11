import unittest
from unittest.mock import AsyncMock, Mock, patch

from fastapi.testclient import TestClient

from be_python.interfaces.http.app import app, metrics
from be_python.interfaces.metrics import HttpMetrics, WorkerMetrics
from be_python.interfaces.messaging.consumer import consume_upload
from test_ingestion import upload_event


class HttpMetricsTests(unittest.TestCase):
    def test_requests_and_unknown_routes_are_bounded(self):
        before = metrics.requests.labels("GET", "/health", "200")._value.get()
        with TestClient(app) as client:
            client.get('/health')
            client.get('/private-document-id?token=secret')
            response = client.get('/metrics')
            self.assertEqual(response.status_code, 200)
            self.assertIn('text/plain', response.headers['content-type'])
        self.assertEqual(metrics.requests.labels("GET", "/health", "200")._value.get(), before + 1)
        self.assertIn('route="unmatched",status="404"', response.text)
        self.assertNotIn('private-document-id', response.text)
        self.assertNotIn('route="/metrics"', response.text)

    def test_independent_registries(self):
        self.assertIsNot(HttpMetrics().registry, HttpMetrics().registry)

    def test_server_errors_are_measured(self):
        from fastapi import FastAPI
        from be_python.interfaces.http.app import MetricsMiddleware
        isolated = FastAPI()
        m = HttpMetrics()
        isolated.add_middleware(MetricsMiddleware, metrics=m)

        @isolated.get('/failure')
        def fail():
            raise RuntimeError('failure')

        with TestClient(isolated, raise_server_exceptions=False) as client:
            self.assertEqual(client.get('/failure').status_code, 500)
        self.assertEqual(m.requests.labels('GET', '/failure', '500')._value.get(), 1)


class WorkerMetricsTests(unittest.IsolatedAsyncioTestCase):
    async def test_outcomes_and_settlement_failures(self):
        for result, error, outcome, action in [
            (3, None, 'indexed', 'ack'),
            (0, None, 'duplicate', 'ack'),
            (None, ValueError('transient'), 'error', 'retry'),
        ]:
            with self.subTest(outcome=outcome):
                m = WorkerMetrics()
                message = AsyncMock(body=upload_event(), headers={})
                with patch('be_python.interfaces.messaging.consumer.worker_metrics', m), patch('be_python.interfaces.messaging.consumer.asyncio.sleep', new_callable=AsyncMock):
                    await consume_upload(message, Mock(return_value=result, side_effect=error))
                self.assertEqual(m.results.labels(outcome)._value.get(), 1)
                self.assertEqual(m.deliveries.labels('document_uploads', action, 'success')._value.get(), 1)
                self.assertEqual(m.active._value.get(), 0)
        m = WorkerMetrics()
        message = AsyncMock(body=upload_event())
        message.ack.side_effect = ConnectionError('ack failed')
        with patch('be_python.interfaces.messaging.consumer.worker_metrics', m), self.assertRaises(ConnectionError):
            await consume_upload(message, Mock(return_value=3))
        self.assertEqual(m.results.labels('indexed')._value.get(), 1)
        self.assertEqual(m.deliveries.labels('document_uploads', 'ack', 'error')._value.get(), 1)
        self.assertEqual(m.deliveries.labels('document_uploads', 'ack', 'success')._value.get(), 0)
        message.reject.assert_not_awaited()

    async def test_permanent_rejections(self):
        from be_python.domain.documents import InvalidDocument
        for body, error, outcome in [(b'bad json', None, 'malformed'), (upload_event(), InvalidDocument('invalid'), 'invalid')]:
            m = WorkerMetrics()
            message = AsyncMock(body=body)
            with patch('be_python.interfaces.messaging.consumer.worker_metrics', m):
                await consume_upload(message, Mock(side_effect=error))
            message.reject.assert_awaited_once_with(requeue=False)
            self.assertEqual(m.results.labels(outcome)._value.get(), 1)
            self.assertEqual(m.deliveries.labels('document_uploads', 'reject', 'success')._value.get(), 1)
