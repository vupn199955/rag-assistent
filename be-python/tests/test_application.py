import unittest
from pathlib import Path
from unittest.mock import MagicMock, Mock
from uuid import UUID

from be_python.application.ingestion import DocumentIngester
from be_python.domain.documents import InvalidDocument, UploadedDocument
from be_python.infrastructure.repository import PostgresEmbeddingRepository


class IngestionUseCaseTests(unittest.TestCase):
    def setUp(self):
        self.document = UploadedDocument(UUID("86e262cc-39bc-4caf-a42a-2e6ce313b3c9"), "file.pdf", "Report.pdf")
        self.storage = Mock()
        self.storage.resolve.return_value = Path("file.pdf")
        self.extract = Mock(return_value=[(1, f"chunk {i}") for i in range(17)])
        self.embed = Mock(side_effect=lambda batch: [[float(i)] for i in range(len(batch))])
        self.repository = Mock()
        self.repository.is_indexed.return_value = False
        self.repository.save_if_absent.return_value = True
        self.ingest = DocumentIngester(self.storage, self.extract, self.embed, self.repository)

    def test_batches_and_persists_all_chunks_in_order(self):
        self.assertEqual(self.ingest(self.document), 17)
        self.assertEqual([len(call.args[0]) for call in self.embed.call_args_list], [16, 1])
        document, rows = self.repository.save_if_absent.call_args.args
        self.assertEqual(document, self.document)
        self.assertEqual([(row.index, row.page, row.content) for row in rows],
                         [(i, 1, f"chunk {i}") for i in range(17)])

    def test_existing_or_concurrently_indexed_document_returns_zero(self):
        self.repository.is_indexed.return_value = True
        self.assertEqual(self.ingest(self.document), 0)
        self.storage.resolve.assert_not_called()
        self.repository.is_indexed.return_value = False
        self.repository.save_if_absent.return_value = False
        self.assertEqual(self.ingest(self.document), 0)

    def test_empty_document_and_embedding_failure_do_not_write(self):
        self.extract.return_value = []
        with self.assertRaises(InvalidDocument):
            self.ingest(self.document)
        self.extract.return_value = [(1, "text")]
        self.embed.side_effect = RuntimeError("unavailable")
        with self.assertRaises(RuntimeError):
            self.ingest(self.document)
        self.repository.save_if_absent.assert_not_called()

    def test_failure_in_later_embedding_batch_does_not_write_earlier_batch(self):
        self.embed.side_effect = [[[0.1]] * 16, ConnectionError("Ollama unavailable")]
        with self.assertRaises(ConnectionError):
            self.ingest(self.document)
        self.assertEqual(self.embed.call_count, 2)
        self.repository.save_if_absent.assert_not_called()


class RepositoryTests(unittest.TestCase):
    def test_rechecks_under_transaction_lock_before_writing(self):
        engine = MagicMock()
        connection = engine.begin.return_value.__enter__.return_value
        connection.execute.return_value.scalar.return_value = 1
        repository = PostgresEmbeddingRepository(engine, "model")
        document = UploadedDocument(UUID("86e262cc-39bc-4caf-a42a-2e6ce313b3c9"), "file.pdf", "Report.pdf")
        self.assertFalse(repository.save_if_absent(document, []))
        statements = [str(call.args[0]) for call in connection.execute.call_args_list]
        self.assertEqual(len(statements), 2)
        self.assertIn("pg_advisory_xact_lock", statements[0])
        self.assertIn("SELECT 1", statements[1])


if __name__ == "__main__":
    unittest.main()
