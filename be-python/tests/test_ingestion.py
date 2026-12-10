import json
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from docling.datamodel.base_models import ConversionStatus, FailureCategory

from be_python.ingestion import (
    CHUNK_OVERLAP,
    CHUNK_SIZE,
    DIMENSIONS,
    EMBEDDING_MODEL,
    InvalidDocument,
    OllamaEmbedder,
    PdfExtractor,
    chunk_text,
    parse_upload_event,
)
from be_python.worker import consume_upload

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

    @patch("be_python.ingestion.urlopen")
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


class UploadConsumerTests(unittest.IsolatedAsyncioTestCase):
    @patch("be_python.worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_docling_retries_timeouts_and_rejects_invalid_input(self, sleep):
        cases = (
            (ConversionStatus.PARTIAL_SUCCESS, FailureCategory.TIMEOUT, True, True),
            (ConversionStatus.FAILURE, FailureCategory.BACKEND_FAILURE, True, True),
            (ConversionStatus.FAILURE, FailureCategory.BACKEND_FAILURE, False, False),
        )
        for status, category, valid, requeue in cases:
            with self.subTest(status=status, category=category, valid=valid):
                sleep.reset_mock()
                extractor = PdfExtractor()
                result = Mock(status=status, errors=[Mock(category=category)])
                result.input.valid = valid
                extractor.converter = Mock()
                extractor.converter.convert.return_value = result
                message = AsyncMock(body=upload_event(), headers={})

                def ingest(document):
                    return extractor(Path(document.filename))

                with self.assertLogs("be_python.worker", level="WARNING"):
                    await consume_upload(message, ingest)
                message.reject.assert_awaited_once_with(requeue=requeue)
                message.ack.assert_not_awaited()
                result.document.export_to_markdown.assert_not_called()
                if requeue:
                    sleep.assert_awaited_once_with(5)
                else:
                    sleep.assert_not_awaited()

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
                with self.assertLogs("be_python.worker", level="WARNING"):
                    await consume_upload(message, ingest)
                if body == b"bad JSON":
                    ingest.assert_not_called()
                message.reject.assert_awaited_once_with(requeue=False)
                message.ack.assert_not_awaited()

    @patch("be_python.worker.asyncio.sleep", new_callable=AsyncMock)
    async def test_requeues_transient_errors_after_backoff(self, sleep):
        message = AsyncMock(body=upload_event(), headers={"x-delivery-count": 2})
        ingest = Mock(side_effect=ConnectionError("Service unavailable"))
        with self.assertLogs("be_python.worker", level="WARNING"):
            await consume_upload(message, ingest)
        sleep.assert_awaited_once_with(20)
        message.reject.assert_awaited_once_with(requeue=True)
        message.ack.assert_not_awaited()
