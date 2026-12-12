"""Opt-in real pgvector tests. Only databases named *_test are accepted."""

import asyncio
import json
import os
import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url
from sqlalchemy.exc import DataError

from be_python.application.ingestion import DocumentIngester
from be_python.domain.documents import EmbeddedChunk, UploadedDocument
from be_python.infrastructure.embeddings import DIMENSIONS, EMBEDDING_MODEL
from be_python.infrastructure.repository import PostgresEmbeddingRepository
from be_python.interfaces.messaging.consumer import consume_upload


def vector(index):
    return [1.0 if i == index else 0.0 for i in range(DIMENSIONS)]


@unittest.skipUnless(os.environ.get("TEST_VECTOR_DATABASE_URL"), "Set TEST_VECTOR_DATABASE_URL")
class RepositoryIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        url = make_url(os.environ["TEST_VECTOR_DATABASE_URL"])
        if not url.database or not url.database.endswith("_test"):
            raise ValueError("TEST_VECTOR_DATABASE_URL must point to a database named *_test")
        cls.schema = f"ingestion_test_{uuid4().hex}"
        cls.admin = create_engine(url)
        cls.addClassCleanup(cls.admin.dispose)
        with cls.admin.begin() as connection:
            connection.execute(text(f'CREATE SCHEMA "{cls.schema}"'))
        cls.addClassCleanup(cls.drop_schema)
        scoped_url = url.update_query_dict({"options": f"-csearch_path={cls.schema},public"})
        cls.engine = create_engine(scoped_url)
        cls.addClassCleanup(cls.engine.dispose)
        config = Path(__file__).resolve().parents[1] / "alembic.ini"
        # Alembic's fileConfig disables existing loggers; isolate its process so
        # migration logging cannot change worker tests or application logging.
        subprocess.run(
            [sys.executable, "-m", "alembic", "-c", str(config), "upgrade", "head"],
            env={**os.environ, "VECTOR_DATABASE_URL": scoped_url.render_as_string(hide_password=False)},
            check=True, timeout=60,
        )

    @classmethod
    def drop_schema(cls):
        with cls.admin.begin() as connection:
            connection.execute(text(f'DROP SCHEMA "{cls.schema}" CASCADE'))

    def setUp(self):
        self.document = UploadedDocument(uuid4(), "fixture.pdf", "Synthetic report.pdf")
        self.repository = PostgresEmbeddingRepository(self.engine, EMBEDDING_MODEL)
        self.chunks = [EmbeddedChunk(i, i // 9 + 1, f"Synthetic chunk {i}", vector(i)) for i in range(17)]

    def rows(self):
        with self.engine.connect() as connection:
            return connection.execute(text("""
                SELECT chunk_index, page_number, filename, original_name, model, content,
                       vector_dims(embedding) AS dimensions, embedding::text AS embedding
                FROM document_embeddings WHERE document_id = :id ORDER BY chunk_index
            """), {"id": self.document.id}).mappings().all()

    def test_ingestion_batches_and_persists_metadata_and_vectors(self):
        extract = Mock(return_value=[(c.page, c.content) for c in self.chunks])
        embed = Mock(side_effect=[[c.vector for c in self.chunks[:16]], [self.chunks[16].vector]])
        storage = Mock()
        ingest = DocumentIngester(storage, extract, embed, self.repository)
        self.assertEqual(ingest(self.document), 17)
        self.assertEqual([len(call.args[0]) for call in embed.call_args_list], [16, 1])
        rows = self.rows()
        self.assertEqual(len(rows), 17)
        for row, chunk in zip(rows, self.chunks, strict=True):
            self.assertEqual((row["chunk_index"], row["page_number"], row["content"]),
                             (chunk.index, chunk.page, chunk.content))
            self.assertEqual((row["filename"], row["original_name"], row["model"], row["dimensions"]),
                             (self.document.filename, self.document.original_name, EMBEDDING_MODEL, DIMENSIONS))
            self.assertEqual(json.loads(row["embedding"]), chunk.vector)
        self.assertEqual(ingest(self.document), 0)
        extract.assert_called_once()
        self.assertEqual(len(self.rows()), 17)

    def test_failed_insert_rolls_back_and_can_be_retried(self):
        invalid = EmbeddedChunk(1, 1, "Invalid dimensions", [1.0])
        with self.assertRaises(DataError):
            self.repository.save_if_absent(self.document, [self.chunks[0], invalid])
        self.assertEqual(self.rows(), [])
        self.assertFalse(self.repository.is_indexed(self.document))
        self.assertTrue(self.repository.save_if_absent(self.document, self.chunks))
        self.assertEqual(len(self.rows()), 17)

    def test_concurrent_duplicates_commit_one_complete_set(self):
        barrier = Barrier(2)

        def save():
            barrier.wait(timeout=10)
            return self.repository.save_if_absent(self.document, self.chunks)

        with ThreadPoolExecutor(max_workers=2) as executor:
            futures = [executor.submit(save) for _ in range(2)]
            results = [future.result(timeout=20) for future in futures]
        self.assertEqual(sorted(results), [False, True])
        self.assertEqual(len(self.rows()), 17)

    def test_consumer_retries_database_failure_and_acknowledges_after_commit(self):
        document = UploadedDocument(self.document.id, f"{self.document.id}.pdf", "Synthetic report.pdf")
        message = AsyncMock(body=json.dumps({
            "pattern": "document.uploaded",
            "data": {"id": str(uuid4()), "topic": "document.uploaded", "createdAt": 1,
                     "payload": {"documentId": str(document.id), "filename": document.filename,
                                 "originalName": document.original_name}},
        }).encode(), headers={})
        # The first response causes a real database error; the retry is valid.
        embed = Mock(side_effect=[[[1.0]], [vector(0)]])
        ingest = DocumentIngester(Mock(), Mock(return_value=[(1, "Synthetic text")]), embed, self.repository)
        with patch("be_python.interfaces.messaging.consumer.asyncio.sleep", new_callable=AsyncMock) as sleep:
            with self.assertLogs("be_python.interfaces.messaging.consumer", level="WARNING"):
                asyncio.run(consume_upload(message, ingest))
            sleep.assert_awaited_once_with(5)
        message.reject.assert_awaited_once_with(requeue=True)
        message.ack.assert_not_awaited()
        self.assertEqual(self.rows(), [])
        asyncio.run(consume_upload(message, ingest))
        message.ack.assert_awaited_once_with()
        self.assertEqual(len(self.rows()), 1)

    def test_cosine_index_and_nearest_neighbor_query(self):
        self.repository.save_if_absent(self.document, self.chunks)
        with self.engine.connect() as connection:
            definition = connection.execute(text("""
                SELECT indexdef FROM pg_indexes
                WHERE schemaname = :schema AND indexname = 'document_embeddings_cosine_idx'
            """), {"schema": self.schema}).scalar_one()
            self.assertIn("USING hnsw", definition)
            self.assertIn("vector_cosine_ops", definition)
            nearest = connection.execute(text("""
                SELECT chunk_index, embedding <=> CAST(:vector AS vector) AS distance
                FROM document_embeddings WHERE document_id = :id
                ORDER BY embedding <=> CAST(:vector AS vector) LIMIT 1
            """), {"id": self.document.id, "vector": json.dumps(self.chunks[3].vector)}).one()
        self.assertEqual(nearest.chunk_index, 3)
        self.assertAlmostEqual(nearest.distance, 0.0)

    def test_async_chat_retrieval_filters_by_cosine_distance(self):
        import httpx
        from sqlalchemy.ext.asyncio import create_async_engine
        from be_python.infrastructure.chat import AsyncPdfRetriever
        from be_python.interfaces.metrics import HttpMetrics

        nearby = vector(3)
        nearby[4] = 1.0
        self.repository.save_if_absent(self.document, [
            *self.chunks, EmbeddedChunk(17, 2, "Related synthetic chunk", nearby),
        ])
        embed_request = httpx.Request("POST", "http://ollama/api/embed")
        client = Mock(post=AsyncMock(side_effect=[
            httpx.Response(200, json={"embeddings": [vector(3)]}, request=embed_request),
            httpx.Response(200, json={"embeddings": [vector(18)]}, request=embed_request),
        ]))

        async def retrieve():
            engine = create_async_engine(self.engine.url)
            try:
                retriever = AsyncPdfRetriever(engine, client, "http://ollama", HttpMetrics())
                self.assertTrue(await retriever.has_documents())
                passages = await retriever.search("synthetic question")
                self.assertEqual([passage.chunk_index for passage in passages], [3, 17])
                self.assertEqual(passages[0].document_id, str(self.document.id))
                self.assertEqual(client.post.await_args.kwargs["json"]["input"], ["search_query: synthetic question"])
                self.assertEqual(await retriever.search("unrelated question"), [])
            finally:
                await engine.dispose()

        asyncio.run(retrieve())
