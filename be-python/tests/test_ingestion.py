import json
import tempfile
import unittest
from pathlib import Path
from urllib.error import URLError
from unittest.mock import AsyncMock, Mock, patch

from be_python.composition import create_ingester
from be_python.domain.documents import InvalidDocument
from be_python.infrastructure.embeddings import DIMENSIONS, EMBEDDING_MODEL, OllamaEmbedder
from be_python.infrastructure.pdf import CHUNK_OVERLAP, CHUNK_SIZE, PdfExtractor, chunk_text
from be_python.interfaces.messaging.events import parse_upload_event
from be_python.interfaces.messaging.consumer import consume_upload

DOCUMENT_ID = "86e262cc-39bc-4caf-a42a-2e6ce313b3c9"


def upload_event(filename=f"{DOCUMENT_ID}.pdf"):
    return json.dumps({
        "pattern": "document.uploaded",
        "data": {
            "id": "510e2902-b0b2-49a7-ad11-3de86022f3eb",
            "topic": "document.uploaded",
            "createdAt": 1796904000000,
            "payload": {
                "documentId": DOCUMENT_ID, "filename": filename, "originalName": "Report.pdf"
            },
        },
    }).encode()


class IngestionTests(unittest.TestCase):
    def test_accepts_the_nest_outbox_envelope(self):
        document = parse_upload_event(upload_event())
        self.assertEqual(str(document.id), DOCUMENT_ID)
        self.assertEqual(document.original_name, "Report.pdf")

    def test_rejects_filenames_that_are_not_the_document_basename(self):
        for filename in ("../test.pdf", f"/tmp/{DOCUMENT_ID}.pdf", "test.pdf"):
            with self.subTest(filename=filename), self.assertRaises(InvalidDocument):
                parse_upload_event(upload_event(filename))

    def test_chunks_are_bounded_and_overlap_even_without_whitespace(self):
        content = "".join(chr(0x4e00 + index) for index in range(1000))
        chunks = list(chunk_text(content))
        reconstructed = chunks[0] + "".join(chunk[CHUNK_OVERLAP:] for chunk in chunks[1:])
        self.assertEqual(reconstructed, content)
        self.assertTrue(all(len(chunk) <= CHUNK_SIZE for chunk in chunks))
        self.assertEqual(list(chunk_text(" \n\t")), [])

    @patch("be_python.infrastructure.embeddings.urlopen")
    def test_ollama_batches_and_checks_dimensions(self, open_url):
        response = open_url.return_value.__enter__.return_value
        vector = [0.1] * DIMENSIONS
        response.read.return_value = json.dumps({"embeddings": [vector, vector]})
        embed = OllamaEmbedder("http://127.0.0.1:11434/")

        self.assertEqual(embed(["first", "second"]), [vector, vector])
        request = open_url.call_args.args[0]
        self.assertEqual(request.full_url, "http://127.0.0.1:11434/api/embed")
        self.assertEqual(json.loads(request.data), {
            "input": ["search_document: first", "search_document: second"],
            "model": EMBEDDING_MODEL,
            "truncate": False,
        })

        response.read.return_value = json.dumps({"embeddings": [[0.1]]})
        with self.assertRaises(ValueError):
            embed(["first"])

    @patch("be_python.infrastructure.pdf.LlamaCloud")
    def test_extractor_preserves_page_numbers_and_rejects_partial_results(self, client_class):
        client = client_class.return_value
        client.files.create.return_value.id = "file-id"
        client.parsing.parse.return_value.markdown.pages = [
            Mock(page_number=2, success=True, markdown="Second page"),
            Mock(page_number=1, success=True, markdown="First page"),
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "document.pdf"
            path.write_bytes(b"%PDF-test")
            extract = PdfExtractor("key")
            self.assertEqual(extract(path), [(1, "First page"), (2, "Second page")])
            client.files.create.assert_called_once_with(file=path, purpose="parse")
            self.assertEqual(client.parsing.parse.call_args.kwargs["expand"], ["markdown"])
            client.parsing.parse.return_value.markdown.pages[0].success = False
            with self.assertRaises(RuntimeError):
                extract(path)
            client.parsing.parse.return_value.markdown.pages = [
                Mock(page_number=1, success=True, markdown="  ")
            ]
            self.assertEqual(extract(path), [])
            path.write_bytes(b"not a PDF")
            with self.assertRaises(InvalidDocument):
                extract(path)

    @patch.dict("os.environ", {"VECTOR_DATABASE_URL": "postgresql://localhost/test"}, clear=True)
    def test_worker_requires_llama_cloud_api_key(self):
        with self.assertRaisesRegex(RuntimeError, "LLAMA_CLOUD_API_KEY"):
            create_ingester()


class UploadConsumerTests(unittest.IsolatedAsyncioTestCase):
    @patch("be_python.interfaces.messaging.consumer.asyncio.sleep", new_callable=AsyncMock)
    async def test_logs_connection_failure_reason_and_retries(self, sleep):
        message = AsyncMock(body=upload_event(), headers={})
        ingest = Mock(side_effect=URLError(ConnectionRefusedError(111, "Connection refused")))
        with self.assertLogs("be_python.interfaces.messaging.consumer", level="WARNING") as logs:
            await consume_upload(message, ingest)
        self.assertIn("URLError: [Errno 111] Connection refused", logs.output[0])
        sleep.assert_awaited_once_with(5)
        message.reject.assert_awaited_once_with(requeue=True)
        message.ack.assert_not_awaited()

    async def test_acknowledges_after_ingestion_or_duplicate_check(self):
        for result in (2, 0):
            with self.subTest(result=result):
                message = AsyncMock(body=upload_event())

                def ingest(document):
                    self.assertEqual(str(document.id), DOCUMENT_ID)
                    message.ack.assert_not_awaited()
                    return result

                await consume_upload(message, ingest)
                message.ack.assert_awaited_once_with()
                message.reject.assert_not_awaited()

    async def test_rejects_malformed_or_unreadable_pdf_without_retry(self):
        for body in (b"bad JSON", upload_event()):
            with self.subTest(body=body):
                ingest = Mock(side_effect=InvalidDocument("PDF has no indexable text"))
                message = AsyncMock(body=body)
                with self.assertLogs("be_python.interfaces.messaging.consumer", level="WARNING"):
                    await consume_upload(message, ingest)
                if body == b"bad JSON":
                    ingest.assert_not_called()
                message.reject.assert_awaited_once_with(requeue=False)
                message.ack.assert_not_awaited()

    @patch("be_python.interfaces.messaging.consumer.asyncio.sleep", new_callable=AsyncMock)
    async def test_requeues_transient_errors_after_backoff(self, sleep):
        message = AsyncMock(body=upload_event(), headers={"x-delivery-count": 2})
        ingest = Mock(side_effect=ConnectionError("Service unavailable"))
        with self.assertLogs("be_python.interfaces.messaging.consumer", level="WARNING"):
            await consume_upload(message, ingest)
        sleep.assert_awaited_once_with(20)
        message.reject.assert_awaited_once_with(requeue=True)
        message.ack.assert_not_awaited()
