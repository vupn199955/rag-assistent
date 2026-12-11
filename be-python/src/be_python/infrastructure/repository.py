"""PostgreSQL persistence for document embeddings."""

import json

from sqlalchemy import Connection, Engine, text

from be_python.domain.documents import EmbeddedChunk, UploadedDocument


class PostgresEmbeddingRepository:
    def __init__(self, engine: Engine, model: str) -> None:
        self.engine = engine
        self.model = model

    @staticmethod
    def _indexed(connection: Connection, document: UploadedDocument) -> bool:
        return connection.execute(text("""
            SELECT 1 FROM document_embeddings WHERE document_id = :id LIMIT 1
        """), {"id": document.id}).scalar() is not None

    def is_indexed(self, document: UploadedDocument) -> bool:
        with self.engine.connect() as connection:
            return self._indexed(connection, document)

    def save_if_absent(self, document: UploadedDocument, chunks: list[EmbeddedChunk]) -> bool:
        rows = [{
            "id": document.id, "index": chunk.index, "page": chunk.page,
            "filename": document.filename, "original_name": document.original_name,
            "model": self.model, "content": chunk.content,
            "vector": json.dumps(chunk.vector),
        } for chunk in chunks]
        with self.engine.begin() as connection:
            lock_id = int.from_bytes(document.id.bytes[:8], signed=True)
            connection.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_id})
            if self._indexed(connection, document):
                return False
            connection.execute(text("""
                INSERT INTO document_embeddings
                    (document_id, chunk_index, page_number, filename, original_name,
                     model, content, embedding)
                VALUES (:id, :index, :page, :filename, :original_name,
                        :model, :content, CAST(:vector AS vector))
            """), rows)
        return True
