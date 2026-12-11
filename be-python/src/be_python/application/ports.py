"""Interfaces required by the document ingestion use case."""

from pathlib import Path
from typing import Protocol

from be_python.domain.documents import EmbeddedChunk, UploadedDocument


class DocumentStorage(Protocol):
    def resolve(self, document: UploadedDocument) -> Path: ...


class DocumentExtractor(Protocol):
    def __call__(self, path: Path) -> list[tuple[int, str]]: ...


class Embedder(Protocol):
    def __call__(self, chunks: list[str]) -> list[list[float]]: ...


class EmbeddingRepository(Protocol):
    def is_indexed(self, document: UploadedDocument) -> bool: ...

    def save_if_absent(self, document: UploadedDocument, chunks: list[EmbeddedChunk]) -> bool: ...
