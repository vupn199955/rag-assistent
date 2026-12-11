"""Coordinate extraction and embedding independently of transport and persistence."""

from be_python.application.ports import DocumentExtractor, DocumentStorage, Embedder, EmbeddingRepository
from be_python.domain.documents import EmbeddedChunk, InvalidDocument, UploadedDocument

BATCH_SIZE = 16


class DocumentIngester:
    def __init__(self, storage: DocumentStorage, extract: DocumentExtractor,
                 embed: Embedder, repository: EmbeddingRepository) -> None:
        self.storage = storage
        self.extract = extract
        self.embed = embed
        self.repository = repository

    def __call__(self, document: UploadedDocument) -> int:
        if self.repository.is_indexed(document):
            return 0
        chunks = self.extract(self.storage.resolve(document))
        if not chunks:
            raise InvalidDocument("PDF has no indexable text")

        rows = []
        for start in range(0, len(chunks), BATCH_SIZE):
            batch = chunks[start : start + BATCH_SIZE]
            vectors = self.embed([content for _, content in batch])
            for index, ((page, content), vector) in enumerate(zip(batch, vectors, strict=True), start):
                rows.append(EmbeddedChunk(index, page, content, vector))
        return len(rows) if self.repository.save_if_absent(document, rows) else 0
